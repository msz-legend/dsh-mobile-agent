// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLDecoder

/**
 * 一键配对深链解析契约。
 *
 * 真实事故：`dshmobile://pair/?base=https%3A%2F%2F...%3A8787&code=NNNNNN`
 * ——Uri.getQueryParameter 对层级式 URI（authority 之后的 `&code=`）返回 null，
 * 于是手机端把一键深链当成「旧版纯地址二维码」，扫码/深链永远配不上对。
 */
class PairingLinkTest {

    private fun link(raw: String): PairingLinkValidator.Parsed? =
        PairingLinkValidator.parse(raw, decode = ::decoder)

    private fun decoder(s: String): String = URLDecoder.decode(s, "UTF-8")

    @Test
    fun `hierarchical deep link keeps code after authority`() {
        val parsed = link("dshmobile://pair/?base=https%3A%2F%2Fdsh.example%3A8787&code=549243")
        assertEquals("549243", parsed?.code)
        assertEquals("https://dsh.example:8787", parsed?.base)
    }

    @Test
    fun `web pair url with base and code parses`() {
        val parsed = link("https://dsh.example/plugins/dsh-mobile-bridge/pair?base=https%3A%2F%2Fdsh.example&code=123456")
        assertEquals("123456", parsed?.code)
        assertEquals("https://dsh.example", parsed?.base)
    }

    @Test
    fun `opaque deep link also parses`() {
        val parsed = link("dshmobile:pair?base=https://dsh.example&code=000111")
        assertEquals("000111", parsed?.code)
    }

    @Test
    fun `legacy url without code is rejected as pairing link`() {
        val parsed = link("https://dsh.example/plugins/dsh-mobile-bridge/pair")
        assertEquals(null, parsed)
    }

    @Test
    fun `caller can tell legacy url from real pairing link`() {
        assertTrue(PairingLinkValidator.isLegacyPairUrl("https://dsh.example/plugins/dsh-mobile-bridge/pair"))
        assertFalse(PairingLinkValidator.isLegacyPairUrl("dshmobile://pair/?base=https%3A%2F%2Fdsh.example&code=1"))
    }

    // P0-1：dshmobile 深链必须携带 pair 头 —— 任意 authority/path 的深链不是配对请求。
    @Test
    fun `deep link with non-pair authority is rejected`() {
        assertEquals(null, link("dshmobile://evil.example?base=https%3A%2F%2Fattacker.example&code=123456"))
        assertEquals(null, link("dshmobile://random/path?base=https%3A%2F%2Fattacker.example&code=123456"))
    }

    @Test
    fun `deep link with pair authority and pair path still parses`() {
        assertTrue(link("dshmobile://pair?base=https://dsh.example&code=123456") != null)
        assertTrue(link("dshmobile://pair/?base=https://dsh.example&code=123456") != null)
        assertTrue(link("dshmobile://host.example/plugins/dsh-mobile-bridge/pair?base=https://dsh.example&code=123456") != null)
    }
}