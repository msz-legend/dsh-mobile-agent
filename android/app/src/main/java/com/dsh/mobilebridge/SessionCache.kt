// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * 会话摘要缓存：原生首屏在 WebView 还没出图时先展示上次的会话列表。
 *
 * 只缓存「打开会话」必需的元数据（id / 标题 / 更新时间），不缓存消息正文。
 * 展示窗口给到 [MAX_AGE_MS]（一周）：首屏的价值就是「离线也能点回上次的会话」，
 * 旧条目靠 [displayRelative] 的「N 天前」自解释，而不是直接隐藏整张列表。
 */
object SessionCache {

    const val KEY = "session.cache.v1"

    /** 数据算「新鲜」的窗口（用于在线状态判断）。 */
    const val FIELD_TTL_MS = 5 * 60_000L

    /** 仍然值得展示的最大年龄；超过就当作历史垃圾。 */
    const val MAX_AGE_MS = 7 * 24 * 60 * 60_000L
    const val MAX_SESSIONS = 200
    const val MAX_TITLE = 200

    data class SessionSummary(
        val sessionId: String,
        val title: String,
        val updatedAt: Long,
        val running: Boolean = false,
        val blank: Boolean = false,
    )

    /** 解析缓存字符串；任何脏数据都当空处理，绝不抛异常。 */
    fun parse(raw: String?): List<SessionSummary> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            val out = ArrayList<SessionSummary>(arr.length())
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("sessionId").trim()
                if (id.isEmpty()) continue
                out.add(
                    SessionSummary(
                        sessionId = id,
                        title = o.optString("title").trim().take(MAX_TITLE),
                        updatedAt = o.optLong("updatedAt", 0L),
                        running = o.optBoolean("running", false),
                        blank = o.optBoolean("blank", false),
                    )
                )
            }
            out
        } catch (_: Exception) {
            emptyList()
        }
    }

    /** 序列化并裁剪到最近 [MAX_SESSIONS] 条。 */
    fun serialize(items: List<SessionSummary>): String {
        val arr = JSONArray()
        items.sortedByDescending { it.updatedAt }.take(MAX_SESSIONS).forEach { s ->
            arr.put(
                JSONObject()
                    .put("sessionId", s.sessionId)
                    .put("title", s.title.take(MAX_TITLE))
                    .put("updatedAt", s.updatedAt)
                    .put("running", s.running)
                    .put("blank", s.blank)
            )
        }
        return arr.toString()
    }

    /** 是否值得展示：空白会话/子代理会话跳过；超过 [MAX_AGE_MS] 的也跳过。 */
    fun isUsable(item: SessionSummary, nowMs: Long): Boolean {
        if (item.sessionId.isBlank()) return false
        if (item.blank) return false
        if (item.sessionId.startsWith("session-sub")) return false
        val age = nowMs - item.updatedAt
        return age <= MAX_AGE_MS && age >= -60_000L
    }

    /** 数据是否新鲜（用于「实时/缓存」这类状态提示）。 */
    fun isFresh(item: SessionSummary, nowMs: Long): Boolean {
        val age = nowMs - item.updatedAt
        return age <= FIELD_TTL_MS && age >= -60_000L
    }

    /** 取可用于首屏的最近 N 条（已按更新时间倒序）。 */
    fun recent(items: List<SessionSummary>, nowMs: Long, limit: Int = 6): List<SessionSummary> =
        items.filter { isUsable(it, nowMs) }.sortedByDescending { it.updatedAt }.take(limit)

    /** 标题为空时给一个稳定占位，避免首屏出现空白行。 */
    fun displayTitle(item: SessionSummary): String =
        item.title.ifBlank { "会话 " + item.sessionId.takeLast(8) }

    /** 首屏副标题：`刚刚 / N 分钟前 / N 小时前 / N 天前`；无法判断时给空串。 */
    fun displayRelative(updatedAt: Long, nowMs: Long): String {
        val delta = (nowMs - updatedAt).coerceAtLeast(0)
        val minute = 60_000L
        val hour = 60 * minute
        val day = 24 * hour
        return when {
            updatedAt <= 0L -> ""
            delta < minute -> "刚刚"
            delta < hour -> "${delta / minute} 分钟前"
            delta < day -> "${delta / hour} 小时前"
            else -> "${delta / day} 天前"
        }
    }

    /** 从本地读缓存（任何异常都当空，首屏不能因为缓存损坏而崩）。 */
    fun load(prefs: android.content.SharedPreferences?): List<SessionSummary> = try {
        parse(prefs?.getString(KEY, null))
    } catch (_: Exception) {
        emptyList()
    }

    /** 写缓存；失败静默（缓存只是加速，不影响正确性）。 */
    fun save(prefs: android.content.SharedPreferences?, items: List<SessionSummary>) {
        if (prefs == null || items.isEmpty()) return
        try {
            prefs.edit().putString(KEY, serialize(items)).apply()
        } catch (_: Exception) {
            // ignore
        }
    }
}
