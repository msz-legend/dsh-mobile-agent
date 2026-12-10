// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * S1 鉴权原语的单元测试：HMAC 证明格式、常量时间校验、token/nonce 校验与随机数。
 * javax.crypto.Mac "HmacSHA256" 在 JVM 单测直接可用（非 android.jar stub）。
 */
class DaemonAuthTest {
    private val token = "a".repeat(32)

    /**
     * 跨语言契约向量：与 PC 侧 Node 实现（node:crypto createHmac('sha256', token).update(msg)）逐字节一致。
     * token = 'a'*32；s| / c| 两条消息的期望值由 Node 侧算出，改动任一端的编码/拼接方式都会在这里红。
     */
    @Test
    fun proofMatchesCrossLanguageKnownAnswerVectors() {
        assertEquals(
            "476f9d1b727db99d838c2c82e2e2c006d336b164689bdc21c584cd62be6ff249",
            DaemonAuth.serverProof(token, "srv", "cli"),
        )
        assertEquals(
            "97e4833d91ed1ec08a3e0027bf6ebe772b736f3a9d69d4eff6b7d5590c63723f",
            DaemonAuth.clientProof(token, "cli", "srv"),
        )
    }

    @Test
    fun proofIs64LowercaseHex() {
        val proof = DaemonAuth.proof(token, "some message")
        assertEquals(64, proof.length)
        assertTrue(proof, proof.all { it in '0'..'9' || it in 'a'..'f' })
    }

    @Test
    fun differentMessagesProduceDifferentProofs() {
        val first = DaemonAuth.proof(token, "s|abc|def")
        val second = DaemonAuth.proof(token, "c|abc|def")
        assertNotEquals(first, second)
    }

    @Test
    fun serverAndClientProofsDifferForSameNonces() {
        val server = DaemonAuth.serverProof(token, "srv", "cli")
        val client = DaemonAuth.clientProof(token, "cli", "srv")
        assertNotEquals(server, client)
    }

    @Test
    fun verifyAcceptsCorrectProofAndRejectsTampered() {
        val expected = DaemonAuth.serverProof(token, "srv", "cli")
        assertTrue(DaemonAuth.verify(token, expected, expected))
        val tampered = ("0" + expected.drop(1))
        assertFalse("flipped first hex digit must fail", DaemonAuth.verify(token, expected, tampered))
        // 不同 token 派生出的证明不会被认证通过：token 参与 HMAC，冒名方无法伪造。
        assertFalse(
            "effects of a different token must fail",
            DaemonAuth.verify(token, expected, DaemonAuth.serverProof("b".repeat(32), "srv", "cli")),
        )
    }

    @Test
    fun isValidTokenBoundaryLengths() {
        assertFalse("31 hex rejected", DaemonAuth.isValidToken("a".repeat(31)))
        assertTrue("32 hex accepted", DaemonAuth.isValidToken("a".repeat(32)))
        assertTrue("128 hex accepted", DaemonAuth.isValidToken("a".repeat(128)))
        assertFalse("129 hex rejected", DaemonAuth.isValidToken("a".repeat(129)))
        assertFalse("non-hex rejected", DaemonAuth.isValidToken("z".repeat(32)))
        assertFalse("uppercase rejected", DaemonAuth.isValidToken("A".repeat(32)))
        assertFalse("empty rejected", DaemonAuth.isValidToken(""))
    }

    @Test
    fun randomHexLengthAndUniqueness() {
        assertEquals(32, DaemonAuth.randomHex().length)
        assertEquals(8, DaemonAuth.randomHex(4).length)
        val seen = HashSet<String>()
        repeat(64) { seen.add(DaemonAuth.randomHex()) }
        assertEquals("64 draws should all be unique", 64, seen.size)
    }

    @Test
    fun isValidNonceBoundaries() {
        assertTrue(DaemonAuth.isValidNonce("a".repeat(16)))
        assertTrue(DaemonAuth.isValidNonce("a".repeat(64)))
        assertFalse(DaemonAuth.isValidNonce("a".repeat(15)))
        assertFalse(DaemonAuth.isValidNonce("a".repeat(65)))
        assertFalse(DaemonAuth.isValidNonce("z".repeat(16)))
    }
}