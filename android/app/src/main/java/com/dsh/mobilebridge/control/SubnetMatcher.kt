// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

/**
 * B1 网段感知的纯逻辑：判断手机当前 IP 与 LAN 通道主机是否同 /24 网段。
 *
 * 根因场景（zhengyuanyuan1）：手机连到别人家 WiFi（192.168.1.x），而 LAN 通道
 * 指向 PC 的内网地址（192.168.0.105）——跨网段且无端口转发，TCP 必然不通。
 * 此时真实探测只会白等 800ms 超时；先比网段可以直接判死、立即选公网/Tailscale。
 *
 * 无法判定（拿不到手机 IP / LAN 主机不是 IPv4）时返回 null，回退到真实探测。
 */
object SubnetMatcher {

    /**
     * 比较 IPv4 是否同 [prefixLen] 网段。
     * 任一侧缺失或不是合法 IPv4 → null（未知，调用方回退到探测）。
     */
    fun sameSubnet(
        phoneIp: String?,
        lanHost: String?,
        prefixLen: Int = 24,
    ): Boolean? {
        if (prefixLen !in 8..32) return null
        val a = parseIpv4(phoneIp) ?: return null
        val b = parseIpv4(lanHost) ?: return null
        val mask = -1 shl (32 - prefixLen)
        return (a and mask) == (b and mask)
    }

    /** 解析点分 IPv4 为 int；非法返回 null。 */
    fun parseIpv4(s: String?): Int? {
        if (s.isNullOrBlank()) return null
        val parts = s.trim().split('.')
        if (parts.size != 4) return null
        var v = 0
        for (p in parts) {
            val n = p.toIntOrNull() ?: return null
            if (n !in 0..255) return null
            v = (v shl 8) or n
        }
        return v
    }

    /** 从 base URL（或裸 host:port）里抠出主机名。 */
    fun hostOf(base: String?): String? {
        if (base.isNullOrBlank()) return null
        val m =
            Regex("^(?:https?://)?([0-9.]+|\\[[0-9a-fA-F:]+\\]|[^/:?#]+)(?::\\d+)?", RegexOption.IGNORE_CASE)
                .find(base.trim())
        return m?.groupValues?.get(1)?.removePrefix("[")?.removeSuffix("]")
    }
}
