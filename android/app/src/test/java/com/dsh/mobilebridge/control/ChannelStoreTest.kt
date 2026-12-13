// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * 容灾顺序契约：撤销 token 后必须先回到公网主通道触发 401 -> 回扫码页，
 * 不能在蜂窝网络下先绕到不可达的 Tailscale-IP / 局域网通道空耗超时。
 */
class ChannelStoreTest {

    private val channels = listOf(
        Channel("primary", "主通道", "primary", "https://dsh.example"),
        Channel("tailscale-funnel", "Funnel", "tailscale", "https://funnel.example.ts.net"),
        Channel("tailscale-ip", "TS IP", "tailscale", "http://100.95.186.9:8787"),
        Channel("public-backup", "备用公网", "public-backup", "https://backup.example"),
        Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
    )

    @Test
    fun `failover prefers public primary over local channels`() {
        val next = ChannelStore.nextFailover(
            channels,
            currentBase = "http://100.95.186.9:8787",
            lastFailedBase = null,
        )
        assertEquals("https://dsh.example", next?.base)
    }

    @Test
    fun `failover skips current and last failed target`() {
        val next = ChannelStore.nextFailover(
            channels,
            currentBase = "https://dsh.example",
            lastFailedBase = "https://funnel.example.ts.net",
        )
        assertEquals("http://100.95.186.9:8787", next?.base)
    }

    @Test
    fun `failover from lan returns to public primary`() {
        val next = ChannelStore.nextFailover(
            channels,
            currentBase = "http://192.168.0.109:8787",
            lastFailedBase = null,
        )
        assertEquals("https://dsh.example", next?.base)
    }

    @Test
    fun `failover prefers public backup over lan when primary is current`() {
        val next = ChannelStore.nextFailover(
            channels = listOf(
                Channel("primary", "主通道", "primary", "https://dsh.example"),
                Channel("public-backup", "备用公网", "public-backup", "https://backup.example"),
                Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
            ),
            currentBase = "https://dsh.example",
            lastFailedBase = null,
        )
        assertEquals("https://backup.example", next?.base)
    }

    /**
     * C 场景回归：[primary, tailscale, lan] 三通道且隧道全挂时，旧的
     * 「只排除上一个目标」逻辑在 primary↔tailscale 间无限乒乓，LAN 永远轮不上
     * （实测 16 次翻转零次 LAN 尝试）。带整轮历史后第三跳必须落到 LAN。
     */
    @Test
    fun `failover sweep reaches lan after public channels failed this episode`() {
        val three = listOf(
            Channel("primary", "主通道", "primary", "https://dsh.example"),
            Channel("tailscale-funnel", "Funnel", "tailscale", "https://funnel.example"),
            Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
        )
        val next = ChannelStore.nextFailover(
            channels = three,
            currentBase = "https://funnel.example",
            failedBases = listOf("https://dsh.example", "https://funnel.example"),
        )
        assertEquals("http://192.168.0.109:8787", next?.base)
    }

    @Test
    fun `failover restarts sweep from best rank after full round tried`() {
        val three = listOf(
            Channel("primary", "主通道", "primary", "https://dsh.example"),
            Channel("tailscale-funnel", "Funnel", "tailscale", "https://funnel.example"),
            Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
        )
        val next = ChannelStore.nextFailover(
            channels = three,
            currentBase = "http://192.168.0.109:8787",
            failedBases = listOf("https://dsh.example", "https://funnel.example", "http://192.168.0.109:8787"),
        )
        assertEquals("https://dsh.example", next?.base)
    }
}
