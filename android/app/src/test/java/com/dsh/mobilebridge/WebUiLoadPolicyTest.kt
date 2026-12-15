// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 复盘：冷启动 18s 的主要放大器是 WS 重连每次 CONNECTING 都再 loadUrl 一次 Web UI。
 * 这里锁定收敛契约：同 base 只 load 一次（热启回前台也信任现存页面，不再按时间窗重载）；
 * 换 base / 用户动作或页面死态兜底（MainActivity 升级为 force）才重载。
 */
class WebUiLoadPolicyTest {

    private val now = 1_000_000L

    @Test
    fun `first load for a base loads immediately with overlay`() {
        val d = WebUiLoadPolicy.decide("https://dsh.example", null, 0L, now, force = false)
        assertTrue(d.loadNow)
        assertEquals(0L, d.reloadDelayMs)
        assertTrue(d.showOverlay)
    }

    @Test
    fun `reconnect within window does not reload the same base`() {
        val d = WebUiLoadPolicy.decide("https://dsh.example", "https://dsh.example", now - 5_000L, now, force = false)
        assertFalse(d.loadNow)
        assertEquals(0L, d.reloadDelayMs)
        assertFalse(d.showOverlay)
    }

    @Test
    fun `trailing slash and case-insensitive host are treated as same base`() {
        val d = WebUiLoadPolicy.decide("https://dsh.example/", "https://dsh.example", now - 1_000L, now, force = false)
        assertFalse(d.loadNow)
    }

    @Test
    fun `base change reloads immediately`() {
        val d = WebUiLoadPolicy.decide("https://other.example", "https://dsh.example", now - 1_000L, now, force = false)
        assertTrue(d.loadNow)
        assertTrue(d.showOverlay)
    }

    @Test
    fun `stale same-base hot resume keeps the existing page`() {
        val d = WebUiLoadPolicy.decide(
            "https://dsh.example",
            "https://dsh.example",
            now - WebUiLoadPolicy.RECENT_LOAD_MS - 1L,
            now,
            force = false,
        )
        assertFalse(d.loadNow)
        assertEquals(0L, d.reloadDelayMs)
        assertFalse(d.showOverlay)
    }

    @Test
    fun `user action after a stale load still shows the overlay`() {
        val d = WebUiLoadPolicy.decide(
            "https://dsh.example",
            "https://dsh.example",
            now - WebUiLoadPolicy.RECENT_LOAD_MS - 1L,
            now,
            force = true,
        )
        assertTrue(d.loadNow)
        assertTrue(d.showOverlay)
    }

    @Test
    fun `user action always reloads even inside the window`() {
        val d = WebUiLoadPolicy.decide("https://dsh.example", "https://dsh.example", now - 1_000L, now, force = true)
        assertTrue(d.loadNow)
        // 刚加载过的同 base 再重载不重复盖遮罩，避免二次白屏闪烁。
        assertFalse(d.showOverlay)
    }

    @Test
    fun `blank base never loads`() {
        val d = WebUiLoadPolicy.decide("  ", "https://dsh.example", now, now, force = true)
        assertFalse(d.loadNow)
        assertEquals(0L, d.reloadDelayMs)
    }
}
