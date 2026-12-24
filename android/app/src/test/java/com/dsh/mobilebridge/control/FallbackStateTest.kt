// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 兜底页四场景判定契约（对应原型 scenarios 表）。
 *
 * 隧道异常必须优先于「有缓存」，否则用户会以为点缓存会话就能连上；
 * 诊断文本必须是可读键值对，不能把 WebView 原始英文页丢给用户。
 */
class FallbackStateTest {

    @Test
    fun `tunnel errors are detected case-insensitively`() {
        assertTrue(FallbackState.isTunnel("Cloudflare Error 1033 Tunnel error"))
        assertTrue(FallbackState.isTunnel("arp.1033"))
        assertFalse(FallbackState.isTunnel("net::ERR_CONNECTION_TIMED_OUT"))
        assertFalse(FallbackState.isTunnel(null))
    }

    @Test
    fun `tunnel beats cache when both apply`() {
        assertEquals(
            FallbackState.Scenario.TUNNEL,
            FallbackState.classify("Error 1033 · Cloudflare Tunnel error", hasCache = true),
        )
    }

    @Test
    fun `bridge plain-text error pages are detected`() {
        val zh =
            "mobile-bridge: 桌面宿主会话已过期且重新登录失败。请回到桌面重新打开本页。\n" +
                "mobile-bridge: The desktop host session expired and re-authentication failed."
        assertTrue(FallbackState.isBridgeErrorText(zh))
        assertTrue(FallbackState.isBridgeErrorText("  too many pairing attempts  "))
        // localStorage 键名「dsh-mobile-bridge:welcome」这类冒号后无空格的文本不算错误正文。
        assertFalse(FallbackState.isBridgeErrorText("dsh-mobile-bridge:welcome"))
        assertFalse(FallbackState.isBridgeErrorText("<!DOCTYPE html><html>"))
        assertFalse(FallbackState.isBridgeErrorText(""))
        assertFalse(FallbackState.isBridgeErrorText(null))
    }

    @Test
    fun `bridge text maps to session scenario even with cache`() {
        assertEquals(
            FallbackState.Scenario.SESSION,
            FallbackState.classify("mobile-bridge: 桌面宿主会话已过期且重新登录失败。", hasCache = true),
        )
    }

    @Test
    fun `timeout picks cached or blank by cache availability`() {
        assertEquals(
            FallbackState.Scenario.CACHED,
            FallbackState.classify("net::ERR_CONNECTION_TIMED_OUT", hasCache = true),
        )
        assertEquals(
            FallbackState.Scenario.BLANK,
            FallbackState.classify("net::ERR_CONNECTION_TIMED_OUT", hasCache = false),
        )
    }

    @Test
    fun `error code falls back to readable placeholder`() {
        assertEquals("net::ERR_CONNECTION_TIMED_OUT", FallbackState.errorCodeOf("net::ERR_CONNECTION_TIMED_OUT", "—"))
        assertEquals("—", FallbackState.errorCodeOf(null, "—"))
        assertEquals("—", FallbackState.errorCodeOf("  ", "—"))
    }

    @Test
    fun `error code keeps first line and truncates long text`() {
        assertEquals(
            "mobile-bridge: line one",
            FallbackState.errorCodeOf("mobile-bridge: line one\nmobile-bridge: line two", "—"),
        )
        assertEquals("x".repeat(120) + "…", FallbackState.errorCodeOf("x".repeat(121), "—"))
    }

    @Test
    fun `diagnostics are readable key-value lines`() {
        val text = FallbackState.diagnosticText(
            code = "Error 1033",
            channel = "主通道",
            stamp = "2026-12-02 08:00",
            note = "错误码只在这里展示。",
            appVersion = "0.8.1",
        )
        assertTrue(text.contains("DSH Mobile Agent 0.8.1"))
        assertTrue(text.contains("错误码：Error 1033"))
        assertTrue(text.contains("通道：主通道"))
        assertTrue(text.contains("发生时间：2026-12-02 08:00"))
        assertTrue(text.contains("说明：错误码只在这里展示。"))
    }

    @Test
    fun `last ok label is empty before any success`() {
        assertEquals("", FallbackState.lastOkLabel(0L))
        assertTrue(FallbackState.lastOkLabel(System.currentTimeMillis()).matches(Regex("\\d{2}:\\d{2}")))
        assertEquals("—", FallbackState.stampLabel(0L))
    }
}
