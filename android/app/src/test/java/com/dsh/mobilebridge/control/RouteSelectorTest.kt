// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RouteSelectorTest {
    private val channels = listOf(
        Channel("primary", "公网主", "primary", "https://dsh.example"),
        Channel("backup", "备用公网", "public-backup", "https://backup.example"),
        Channel("tailscale", "Tailscale", "tailscale", "http://100.1.2.3:8787"),
        Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
    )

    @Test
    fun `wifi with reachable lan prefers lan`() {
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "https://dsh.example",
            transport = "wifi",
            lanReachable = true,
            primaryHealthy = true,
        )
        assertEquals("http://192.168.0.109:8787", decision.channel?.base)
        assertEquals("网络切换·WiFi→局域网", decision.reason)
    }

    @Test
    fun `wifi with unreachable lan prefers primary`() {
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "http://192.168.0.109:8787",
            transport = "wifi",
            lanReachable = false,
            primaryHealthy = true,
        )
        assertEquals("https://dsh.example", decision.channel?.base)
    }

    @Test
    fun `cellular prefers primary then backup and skips unhealthy primary`() {
        val primary = RouteSelector.best(
            channels = channels,
            currentBase = "http://192.168.0.109:8787",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = true,
        )
        assertEquals("https://dsh.example", primary.channel?.base)

        val backup = RouteSelector.best(
            channels = channels,
            currentBase = "https://dsh.example",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = false,
        )
        assertEquals("https://backup.example", backup.channel?.base)
    }

    @Test
    fun `no switch when current is already best`() {
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "https://dsh.example/",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = true,
        )
        assertNull(decision.channel)
    }

    @Test
    fun `transport label does not claim primary`() {
        assertEquals("WiFi", RouteSelector.transportLabel("WIFI"))
        assertEquals("蜂窝", RouteSelector.transportLabel("cellular"))
        assertEquals("以太网", RouteSelector.transportLabel("ethernet"))
        assertEquals("离线", RouteSelector.transportLabel("lost"))
    }
}
