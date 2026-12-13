// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 通道粘性守卫契约：健康连接（CONNECTED）不被小幅 rank 改善打断。
 *
 * 每次切通道都会 connectInternal(forceUiReload=true) → WebView 整页 reload，
 * "看着看着页面就重载"比小幅 rank 收益更伤体验；只有候选通道 rank 严格优
 * ≥2 级或当前通道在当前网络下不可用（rank=null）才放行切换。
 */
class RouteStickyGuardTest {

    private val channels = listOf(
        Channel("primary", "公网主", "primary", "https://dsh.example"),
        Channel("backup", "备用公网", "public-backup", "https://backup.example"),
        Channel("tailscale", "Tailscale", "tailscale", "http://100.1.2.3:8787"),
        Channel("lan", "局域网", "lan", "http://192.168.0.109:8787"),
    )

    // ---------- shouldSwitchForRankGain 纯判定 ----------

    @Test
    fun `small rank gain does not switch`() {
        // 蜂窝下 primary(0) → backup(1) 只优 1 级，不值得整页 reload
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 1, targetRank = 0))
    }

    @Test
    fun `big rank gain switches`() {
        // 蜂窝下 backup(1) → primary(0) 差 1 不切；tailscale(2) → primary(0) 差 2 切
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 1, targetRank = 0))
        assertTrue(RouteSelector.shouldSwitchForRankGain(currentRank = 2, targetRank = 0))
    }

    @Test
    fun `equal or worse rank never switches`() {
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 1, targetRank = 1))
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 0, targetRank = 1))
    }

    @Test
    fun `unavailable target rank blocks switch`() {
        // 目标通道在当前网络下不可用（如局域网通道在蜂窝下 rank=null）绝不切
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 3, targetRank = null))
    }

    @Test
    fun `unavailable current rank always allows switch`() {
        // 当前通道在当前网络下不可用（如冷却中的主通道）：任何可用候选都可切
        assertTrue(RouteSelector.shouldSwitchForRankGain(currentRank = null, targetRank = 1))
        assertTrue(RouteSelector.shouldSwitchForRankGain(currentRank = null, targetRank = 0))
    }

    @Test
    fun `custom min gain threshold is honored`() {
        assertTrue(RouteSelector.shouldSwitchForRankGain(currentRank = 1, targetRank = 0, minGain = 1))
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank = 2, targetRank = 0, minGain = 3))
    }

    // ---------- rankOf：evaluateRoute 里复用的 rank 查询 ----------

    @Test
    fun `rankOf matches rank table cellular`() {
        assertEquals(0, RouteSelector.rankOf("primary", localNetwork = false, lanReachable = false, primaryHealthy = true))
        assertEquals(1, RouteSelector.rankOf("public-backup", localNetwork = false, lanReachable = false, primaryHealthy = true))
        assertEquals(2, RouteSelector.rankOf("tailscale", localNetwork = false, lanReachable = false, primaryHealthy = true))
        assertNull(RouteSelector.rankOf("lan", localNetwork = false, lanReachable = false, primaryHealthy = true))
        assertNull(RouteSelector.rankOf("primary", localNetwork = false, lanReachable = false, primaryHealthy = false))
    }

    @Test
    fun `rankOf matches rank table wifi with lan`() {
        assertEquals(0, RouteSelector.rankOf("lan", localNetwork = true, lanReachable = true, primaryHealthy = true))
        assertEquals(1, RouteSelector.rankOf("primary", localNetwork = true, lanReachable = true, primaryHealthy = true))
        assertEquals(2, RouteSelector.rankOf("public-backup", localNetwork = true, lanReachable = true, primaryHealthy = true))
        assertEquals(3, RouteSelector.rankOf("tailscale", localNetwork = true, lanReachable = true, primaryHealthy = true))
    }

    // ---------- 组合场景：与 RouteSelector.best 对齐（蜂窝下粘住备份，不回切主） ----------

    @Test
    fun `connected backup stays put when primary recovers on cellular`() {
        // 场景复现：蜂窝下主通道抖动 → 已切到 backup(1) → 主通道恢复(0)。
        // rank 差仅 1 < 2，粘住不切；页面不再整页 reload。
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "https://backup.example",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = true,
        )
        val target = decision.channel
        val current = channels.first { it.base == "https://backup.example" }
        val targetRank = target?.let {
            RouteSelector.rankOf(it.kind, localNetwork = false, lanReachable = false, primaryHealthy = true)
        }
        val currentRank = RouteSelector.rankOf(current.kind, localNetwork = false, lanReachable = false, primaryHealthy = true)
        assertFalse(RouteSelector.shouldSwitchForRankGain(currentRank, targetRank))
    }

    @Test
    fun `connected tailscale switches when primary recovers on cellular`() {
        // tailscale(2) → primary(0) 差 2 ≥ 2：值得切，放行。
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "http://100.1.2.3:8787",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = true,
        )
        val target = decision.channel
        val current = channels.first { it.base == "http://100.1.2.3:8787" }
        val targetRank = target?.let {
            RouteSelector.rankOf(it.kind, localNetwork = false, lanReachable = false, primaryHealthy = true)
        }
        val currentRank = RouteSelector.rankOf(current.kind, localNetwork = false, lanReachable = false, primaryHealthy = true)
        assertTrue(RouteSelector.shouldSwitchForRankGain(currentRank, targetRank))
    }

    @Test
    fun `disconnected channel always switches regardless of rank gap`() {
        // 当前连接不健康（evaluateRoute 里 lastStatus != CONNECTED）：守卫不介入，
        // RouteSelector.best 直接给出目标（这里 backup → primary 差 1 也切）。
        val decision = RouteSelector.best(
            channels = channels,
            currentBase = "https://backup.example",
            transport = "cellular",
            lanReachable = false,
            primaryHealthy = true,
        )
        assertEquals("https://dsh.example", decision.channel?.base)
    }
}
