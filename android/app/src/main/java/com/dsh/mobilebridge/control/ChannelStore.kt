// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONArray
import org.json.JSONObject

/** 一条候选连接通道（与 PC lib/channels.js buildChannels 输出一致）。 */
data class Channel(
    val id: String,
    val label: String,
    val kind: String,
    val base: String,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("label", label)
        put("kind", kind)
        put("base", base)
    }

    companion object {
        fun fromJson(json: JSONObject): Channel = Channel(
            id = json.optString("id", ""),
            label = json.optString("label", ""),
            kind = json.optString("kind", ""),
            base = json.optString("base", ""),
        )
    }
}

/**
 * 通道列表的纯逻辑：解析 JSON、规范化 base、按白名单校验、容灾轮换。
 * 不持有任何连接状态，便于单测。
 */
object ChannelStore {
    private val BASE_RE = Regex("^https?://[^\\s/?#]+", RegexOption.IGNORE_CASE)

    fun normalize(base: String?): String? {
        if (base == null) return null
        val m = BASE_RE.find(base.trim()) ?: return null
        return m.value.trimEnd('/')
    }

    fun parse(json: String?): List<Channel> {
        if (json.isNullOrEmpty()) return emptyList()
        return try {
            val arr = JSONArray(json)
            (0 until arr.length()).mapNotNull { i ->
                val obj = arr.optJSONObject(i) ?: return@mapNotNull null
                val c = Channel.fromJson(obj)
                if (normalize(c.base) != null) c else null
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun serialize(channels: List<Channel>): String {
        val arr = JSONArray()
        channels.forEach { arr.put(it.toJson()) }
        return arr.toString()
    }

    /** 切换/容灾目标必须在白名单内（防把手机指到任意地址）。 */
    fun isAllowed(channels: List<Channel>, base: String?): Boolean {
        val clean = normalize(base) ?: return false
        return channels.any { normalize(it.base) == clean }
    }

    /**
     * 自动容灾：从当前 base 之后的下一个可用通道开始轮换，跳过 lastFailedBase。
     * 返回 null 表示没有可切换的候选（保持当前通道，继续指数退避）。
     */
    fun nextFailover(
        channels: List<Channel>,
        currentBase: String?,
        lastFailedBase: String?,
    ): Channel? {
        if (channels.isEmpty()) return null
        val current = normalize(currentBase)
        val failed = normalize(lastFailedBase)
        val startIndex = channels.indexOfFirst { normalize(it.base) == current }
        val ordered = if (startIndex >= 0) {
            channels.drop(startIndex + 1) + channels.take(startIndex)
        } else {
            channels
        }
        // 只在有 >1 条不同通道时才轮换；排除当前与上次失败目标。
        return ordered.firstOrNull { c ->
            val b = normalize(c.base)
            b != current && b != failed
        }
    }
}
