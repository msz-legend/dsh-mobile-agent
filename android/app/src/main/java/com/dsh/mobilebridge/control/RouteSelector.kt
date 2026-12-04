// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

/**
 * 纯逻辑：按当前网络类型 + 探测结果选最优通道。
 *
 * 不持有网络/连接资源，便于单测；Controller 负责探测局域网和主通道健康度。
 */
object RouteSelector {
    data class Decision(
        val channel: Channel?,
        val reason: String,
    )

    fun transportLabel(transport: String?): String = when (transport?.trim()?.lowercase()) {
        "wifi" -> "WiFi"
        "ethernet" -> "以太网"
        "cellular" -> "蜂窝"
        "lost" -> "离线"
        else -> "未知网络"
    }

    fun isLocalNetwork(transport: String?): Boolean = when (transport?.trim()?.lowercase()) {
        "wifi", "ethernet" -> true
        else -> false
    }

    /**
     * 选出当前网络下应该使用的通道。
     * 返回 channel=null + reason 表示当前通道已经是最优，不需要重连。
     */
    fun best(
        channels: List<Channel>,
        currentBase: String?,
        transport: String?,
        lanReachable: Boolean,
        primaryHealthy: Boolean,
    ): Decision {
        if (channels.isEmpty()) return Decision(null, "无候选通道")
        if (transport?.trim()?.lowercase() == "lost") return Decision(null, "网络已断开，暂不选路")

        val current = ChannelStore.normalize(currentBase)
        val local = isLocalNetwork(transport)
        val ranked = channels.mapNotNull { channel ->
            val base = ChannelStore.normalize(channel.base) ?: return@mapNotNull null
            val rank = rank(
                kind = channel.kind,
                localNetwork = local,
                lanReachable = lanReachable,
                primaryHealthy = primaryHealthy,
            ) ?: return@mapNotNull null
            Ranked(channel, base, rank)
        }.sortedWith(compareBy<Ranked> { it.rank }.thenBy { it.channel.id })

        val best = ranked.firstOrNull() ?: return Decision(null, "当前网络下没有可用通道")
        if (best.base == current) return Decision(null, "当前通道已是最优")

        val reason = buildString {
            append("网络切换·")
            append(transportLabel(transport))
            append("→")
            append(ChannelLabel.shortLabel(best.channel.kind))
        }
        return Decision(best.channel, reason)
    }

    private data class Ranked(val channel: Channel, val base: String, val rank: Int)

    /** rank 越小越优先；null 表示当前网络下不推荐该通道。 */
    private fun rank(
        kind: String,
        localNetwork: Boolean,
        lanReachable: Boolean,
        primaryHealthy: Boolean,
    ): Int? = when (kind.trim().lowercase()) {
        "lan" -> if (localNetwork && lanReachable) 0 else null
        "primary" -> if (primaryHealthy) {
            if (localNetwork && lanReachable) 1 else 0
        } else null
        "public-backup" -> if (localNetwork && lanReachable) 2 else 1
        "tailscale" -> if (localNetwork && lanReachable) 3 else 2
        else -> null
    }
}
