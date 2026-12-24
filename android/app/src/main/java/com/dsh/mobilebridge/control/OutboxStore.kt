// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONObject
import java.util.UUID

/** 出站事件队列中的一条（seq 单调递增，代表产生顺序）。 */
data class OutboxEntry(
    val seq: Long,
    val eventId: String,
    val event: String,
    val payloadJson: String,
    val attempts: Int,
)

/** 退避策略（纯函数，便于 JVM 单测）。 */
object OutboxPolicy {
    const val MAX_ATTEMPTS = 8
    /** 事件 TTL：超过一天还没送达的事件不再补发，避免重放陈旧通知。 */
    const val EVENT_TTL_MS = 24 * 60 * 60 * 1000L
    private const val BASE_DELAY_MS = 2_000L
    private const val MAX_DELAY_MS = 5 * 60_000L

    /** 创建时间早于 now - ttl 的事件已过期；恰好等于 TTL 时仍可补发。 */
    fun isExpired(createdAt: Long, now: Long, ttlMs: Long = EVENT_TTL_MS): Boolean = now - createdAt > ttlMs

    /** 第 attempts 次失败后的重试延迟：2s、4s、8s……封顶 5 分钟。 */
    fun retryDelayMs(attempts: Int): Long {
        if (attempts <= 0) return 0L
        val shift = (attempts - 1).coerceAtMost(10)
        return (BASE_DELAY_MS shl shift).coerceAtMost(MAX_DELAY_MS)
    }
}

/**
 * 出站事件持久队列（里程碑 1，PRD M1-F5 的 PC 对端）。
 *
 * 事件在发出前先落盘：连接断开、进程被杀、通知服务被回收都不再丢事件；
 * 重连后按 seq 顺序重放，PC 端按 (sourceId, eventId) 去重，因此重放是安全的。
 * 状态机：pending -> sent -> acked，失败可回 pending（退避）或 dead（超上限）。
 *
 * 用 SQLiteOpenHelper 直写（评审决议），不引入 Room。
 */
class OutboxStore(
    context: Context,
    name: String = "event-outbox.db",
) : SQLiteOpenHelper(context.applicationContext, name, null, VERSION) {
    companion object {
        const val VERSION = 1

        private const val TABLE = "outbox"

        const val STATUS_PENDING = "pending"
        const val STATUS_SENT = "sent"
        const val STATUS_ACKED = "acked"
        const val STATUS_DEAD = "dead"

        /** 已 ACK 或死信在队列里最多留 7 天，避免磁盘无限增长。 */
        const val RETENTION_MS = 7L * 24 * 60 * 60 * 1000

        /** 新事件分配稳定 id：重试时复用，PC 端据此幂等。 */
        fun newEventId(): String = UUID.randomUUID().toString()
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS $TABLE (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                event_id TEXT NOT NULL UNIQUE,
                event TEXT NOT NULL,
                payload TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT '$STATUS_PENDING',
                attempts INTEGER NOT NULL DEFAULT 0,
                next_retry_at INTEGER NOT NULL DEFAULT 0,
                last_error TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )
            """.trimIndent(),
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS outbox_status ON $TABLE(status, next_retry_at, seq)")
    }

    override fun onUpgrade(
        db: SQLiteDatabase,
        oldVersion: Int,
        newVersion: Int,
    ) {
        // 目前只有 v1；后续加列时在这里按版本迁移。
    }

    /** 入队一条事件，返回分配的 eventId（调用方重试时复用同一条记录）。 */
    fun enqueue(
        event: String,
        payloadJson: String,
        now: Long,
    ): String {
        val eventId = newEventId()
        val values =
            ContentValues().apply {
                put("event_id", eventId)
                put("event", event)
                put("payload", payloadJson)
                put("status", STATUS_PENDING)
                put("attempts", 0)
                put("next_retry_at", 0L)
                put("created_at", now)
                put("updated_at", now)
            }
        writableDatabase.insertOrThrow(TABLE, null, values)
        return eventId
    }

    /** 当前可发送的事件（按产生顺序）。 */
    fun next(
        now: Long,
        limit: Int,
    ): List<OutboxEntry> {
        val rows = mutableListOf<OutboxEntry>()
        readableDatabase
            .query(
                TABLE,
                arrayOf("seq", "event_id", "event", "payload", "attempts"),
                "status = ? AND next_retry_at <= ?",
                arrayOf(STATUS_PENDING, now.toString()),
                null,
                null,
                "seq ASC",
                limit.toString(),
            ).use { cursor ->
                while (cursor.moveToNext()) {
                    rows.add(
                        OutboxEntry(
                            seq = cursor.getLong(0),
                            eventId = cursor.getString(1),
                            event = cursor.getString(2),
                            payloadJson = cursor.getString(3),
                            attempts = cursor.getInt(4),
                        ),
                    )
                }
            }
        return rows
    }

    fun markSent(
        eventId: String,
        now: Long,
    ) {
        update(eventId, STATUS_SENT, now) { it }
    }

    fun markAcked(
        eventId: String,
        now: Long,
    ) {
        update(eventId, STATUS_ACKED, now) { it }
    }

    /** 发送失败：attempts+1，未超上限则退避重试，超上限进死信。 */
    fun markFailed(
        eventId: String,
        error: String?,
        now: Long,
        maxAttempts: Int = OutboxPolicy.MAX_ATTEMPTS,
    ) {
        val attempts = attemptsOf(eventId) + 1
        val status = if (attempts >= maxAttempts) STATUS_DEAD else STATUS_PENDING
        val values =
            ContentValues().apply {
                put("status", status)
                put("attempts", attempts)
                put("last_error", error?.take(300))
                put("updated_at", now)
                put("next_retry_at", if (status == STATUS_PENDING) now + OutboxPolicy.retryDelayMs(attempts) else 0L)
            }
        writableDatabase.update(TABLE, values, "event_id = ?", arrayOf(eventId))
    }

    /** 断线时把已发送未确认的条目放回 pending，重连后按序重放。 */
    fun resetSentToPending(now: Long): Int {
        val values =
            ContentValues().apply {
                put("status", STATUS_PENDING)
                put("next_retry_at", 0L)
                put("updated_at", now)
            }
        return writableDatabase.update(TABLE, values, "status = ?", arrayOf(STATUS_SENT))
    }

    /** 未确认的已发送条数（发送窗口等待 ACK 用）。 */
    fun sentCount(): Int = countByStatus(STATUS_SENT)

    /** ACK 超时：所有 sent 条目各记一次失败（退避重试或进入死信），返回处理条数。 */
    fun retrySent(
        now: Long,
        maxAttempts: Int = OutboxPolicy.MAX_ATTEMPTS,
    ): Int {
        val ids = mutableListOf<String>()
        readableDatabase.query(TABLE, arrayOf("event_id"), "status = ?", arrayOf(STATUS_SENT), null, null, "seq ASC").use { cursor ->
            while (cursor.moveToNext()) ids.add(cursor.getString(0))
        }
        ids.forEach { markFailed(it, "ack-timeout", now, maxAttempts) }
        return ids.size
    }

    fun pendingCount(): Int = countByStatus(STATUS_PENDING)

    fun deadCount(): Int = countByStatus(STATUS_DEAD)

    /** 把超过 TTL 仍未送达的事件标为死信，避免断网很久后补发陈旧通知。 */
    fun expire(now: Long, ttlMs: Long = OutboxPolicy.EVENT_TTL_MS): Int {
        val cutoff = now - ttlMs
        val values =
            ContentValues().apply {
                put("status", STATUS_DEAD)
                put("last_error", "expired")
                put("updated_at", now)
            }
        return writableDatabase.update(TABLE, values, "status IN (?, ?) AND created_at < ?", arrayOf(STATUS_PENDING, STATUS_SENT, cutoff.toString()))
    }

    /** 清理已结束（acked/dead）且超过保留期的行。 */
    fun prune(now: Long): Int {
        val cutoff = now - RETENTION_MS
        return writableDatabase.delete(
            TABLE,
            "status IN (?, ?) AND updated_at < ?",
            arrayOf(STATUS_ACKED, STATUS_DEAD, cutoff.toString()),
        )
    }

    /** 死信重放（调试/用户手动恢复）。 */
    fun replayDead(now: Long): Int {
        val values =
            ContentValues().apply {
                put("status", STATUS_PENDING)
                put("attempts", 0)
                put("next_retry_at", 0L)
                putNull("last_error")
                put("updated_at", now)
            }
        return writableDatabase.update(TABLE, values, "status = ?", arrayOf(STATUS_DEAD))
    }

    private fun update(
        eventId: String,
        status: String,
        now: Long,
        mutate: (ContentValues) -> ContentValues,
    ) {
        val values =
            mutate(
                ContentValues().apply {
                    put("status", status)
                    put("updated_at", now)
                },
            )
        writableDatabase.update(TABLE, values, "event_id = ?", arrayOf(eventId))
    }

    private fun attemptsOf(eventId: String): Int =
        readableDatabase.query(TABLE, arrayOf("attempts"), "event_id = ?", arrayOf(eventId), null, null, null).use { cursor ->
            if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }

    private fun countByStatus(status: String): Int =
        readableDatabase.rawQuery("SELECT COUNT(*) FROM $TABLE WHERE status = ?", arrayOf(status)).use { cursor: Cursor ->
            if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
}

/** JSON 字符串转回 Map，供重建 EventFrame。 */
fun payloadMap(json: String): Map<String, Any?> {
    val obj = JSONObject(json)
    val map = mutableMapOf<String, Any?>()
    obj.keys().forEach { key -> map[key] = obj.get(key) }
    return map
}
