// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * 可靠发送器：把 [EventFrame] 持久化到 [OutboxStore]，并在连接可用时按顺序发送。
 *
 * 不变量：
 * - submit 先落盘再发送，返回前事件已持久（进程被杀也不丢）。
 * - 同一时刻只有一个发送循环；发送窗口内等待 PC 的 ACK。
 * - ACK 超时或断线：未确认条目回 pending 并退避重试，超过上限进死信。
 * - eventId 在入队时分配，重试复用；PC 端按 (sourceId, eventId) 去重。
 */
class ReliableSender(
    private val outbox: OutboxStore,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val ackTimeoutMs: Long = 15_000L,
    private val batchSize: Int = 8,
) {
    private val lock = Any()
    private var sender: ((String) -> Boolean)? = null
    private var flushJob: Job? = null

    /** 连接建立：挂上发送函数并立即重放队列。 */
    fun attach(send: (String) -> Boolean) {
        synchronized(lock) { sender = send }
        // 进程被杀后 detach 不会执行：上次「已发送未确认」的条目回到 pending 重发（PC 端按事件 ID 幂等）。
        outbox.resetSentToPending(now())
        flush()
    }

    /** 连接断开：摘掉发送函数，已发送未确认的条目回到 pending。 */
    fun detach() {
        synchronized(lock) { sender = null }
        outbox.resetSentToPending(now())
    }

    /** 新事件：先落盘，再尝试发送。 */
    fun submit(event: EventFrame) {
        try {
            val payload = org.json.JSONObject(event.payload).toString()
            outbox.enqueue(event.event, payload, now())
        } catch (e: Exception) {
            Log.e(TAG, "enqueue failed", e)
            return
        }
        flush()
    }

    /** PC 确认收到：标记 acked，继续发送后续事件。 */
    fun onAck(eventId: String) {
        if (eventId.isBlank()) return
        try {
            outbox.markAcked(eventId, now())
        } catch (e: Exception) {
            Log.e(TAG, "ack failed", e)
        }
        flush()
    }

    private fun flush() {
        synchronized(lock) {
            if (flushJob?.isActive == true) return
            flushJob =
                scope.launch {
                    try {
                        flushLoop()
                    } finally {
                        synchronized(lock) { flushJob = null }
                    }
                }
        }
    }

    private suspend fun flushLoop() {
        while (scope.isActive) {
            val send = synchronized(lock) { sender } ?: return
            // 断网太久的事件不再补发：TTL 过期直接进死信，可手动重放。
            outbox.expire(now())
            val batch = outbox.next(now(), batchSize)
            if (batch.isEmpty()) return

            var sentAny = false
            for (entry in batch) {
                val frame = EventFrame(entry.event, payloadMap(entry.payloadJson), entry.eventId)
                val ok = try {
                    send(FrameCodec.encodeEvent(frame))
                } catch (e: Exception) {
                    Log.e(TAG, "send threw", e)
                    false
                }
                if (!ok) break
                outbox.markSent(entry.eventId, now())
                sentAny = true
            }
            if (!sentAny) return

            // 等 ACK，最多 ackTimeoutMs；全部确认则立刻进入下一批。
            val deadline = now() + ackTimeoutMs
            while (now() < deadline && outbox.sentCount() > 0 && synchronized(lock) { sender } != null) {
                delay(250L)
            }
            if (outbox.sentCount() > 0) {
                // 超时未确认：记失败并退避（PC 端幂等，重发安全）。
                outbox.retrySent(now())
            }
            if (synchronized(lock) { sender } == null) return
            if (outbox.pendingCount() == 0 && outbox.sentCount() == 0) return
            outbox.prune(now())
        }
    }

    companion object {
        private const val TAG = "ReliableSender"
    }
}
