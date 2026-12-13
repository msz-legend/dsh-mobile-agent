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
     * 自动容灾：优先公网主通道，其次 Tailscale，再其次第二公网通道，最后才局域网。
     * 撤销 token 后必须尽快从公网主通道拿到 401 回到扫码页；
     * 若按服务端返回顺序从 Tailscale-IP/LAN 轮换，蜂窝网络下会先空耗两次超时。
     * 返回 null 表示没有可切换的候选（保持当前通道，继续指数退避）。
     */
    fun nextFailover(
        channels: List<Channel>,
        currentBase: String?,
        lastFailedBase: String?,
    ): Channel? = nextFailover(channels, currentBase, listOfNotNull(lastFailedBase))

    /**
     * 带本轮故障记忆的容灾轮换。只排除「上一个目标」（lastFailedBase）会让
     * [primary, tailscale, lan] 三个候选退化成 primary↔tailscale 无限乒乓——
     * 只要更高 rank 的通道永远有一个不是 current，rank 最低者（局域网）永远
     * 不被尝试（C 场景实测 16 次翻转零次 LAN 尝试）。failedBases 传入本轮
     * 故障以来已尝试过的通道：先按 rank 试未试过的；全部试过一轮后再从 rank
     * 最高（数值最小）重新开始扫描，保证每个候选每轮至少被试一次。
     */
    fun nextFailover(
        channels: List<Channel>,
        currentBase: String?,
        failedBases: List<String>,
    ): Channel? {
        if (channels.isEmpty()) return null
        val current = normalize(currentBase)
        val failed = failedBases.mapNotNull { normalize(it) }.toSet()
        val eligible = channels.filter { c ->
            val b = normalize(c.base)
            b != null && b != current
        }
        if (eligible.isEmpty()) return null
        val untried = eligible.filter { normalize(it.base) !in failed }
        return (untried.ifEmpty { eligible }).minByOrNull { failoverRank(it) }
    }

    private fun failoverRank(channel: Channel): Int =
        when (channel.kind.trim().lowercase()) {
            "primary" -> 0
            "tailscale" -> 1
            "public-backup" -> 2
            "lan" -> 3
            else -> 3
        }
}
