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
}
