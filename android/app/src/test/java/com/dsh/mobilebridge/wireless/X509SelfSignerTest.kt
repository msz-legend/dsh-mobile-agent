// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.cert.X509Certificate
import java.util.Date

/**
 * [X509SelfSigner] 的纯 JVM 验证：不需要真机，也不需要 BouncyCastle。
 *
 * 这里覆盖的是「证书能被平台解析 + 公钥一致 + 签名可验证」这三件 ADB TLS 真正依赖的事，
 * 一旦回归会立刻在单测里暴露，而不是等到真机配对时报 NoClassDefFoundError。
 */
class X509SelfSignerTest {
    private val pair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()

    @Test
    fun producesParseableX509WithMatchingPublicKey() {
        val cert = X509SelfSigner.create(pair.public, pair.private) as X509Certificate
        // ADB 的核心要求：证书里的公钥必须就是认证用的那把
        assertEquals(pair.public, cert.publicKey)
        assertEquals("CN=dsh-mobile-bridge", cert.subjectX500Principal.name)
        assertEquals(cert.subjectX500Principal, cert.issuerX500Principal)
    }

    @Test
    fun signatureVerifiesWithOwnPublicKey() {
        val cert = X509SelfSigner.create(pair.public, pair.private) as X509Certificate
        cert.verify(pair.public) // 自签名：用同一把公钥验签必须通过
    }

    @Test
    fun validityWindowCoversRequestedDays() {
        val now = Date(1_700_000_000_000L)
        val cert = X509SelfSigner.create(pair.public, pair.private, validityDays = 30, now = now) as X509Certificate
        assertTrue(cert.notBefore.time <= now.time)
        assertEquals(30L * 24 * 60 * 60 * 1000, cert.notAfter.time - now.time)
    }

    @Test
    fun customCommonNameIsEncoded() {
        val cert = X509SelfSigner.create(pair.public, pair.private, commonName = "dsh-test") as X509Certificate
        assertEquals("CN=dsh-test", cert.subjectX500Principal.name)
    }

    @Test
    fun rejectsNonRsaKeys() {
        val ec = KeyPairGenerator.getInstance("EC").apply { initialize(256) }.generateKeyPair()
        try {
            X509SelfSigner.create(ec.public, ec.private)
            org.junit.Assert.fail("non-RSA must be rejected: ADB TLS auth is RSA-only")
        } catch (expected: IllegalArgumentException) {
            assertTrue(expected.message!!.contains("RSA"))
        }
    }

    @Test
    fun encodedDerRoundTripsThroughCertificateFactory() {
        val cert = X509SelfSigner.create(pair.public, pair.private)
        val reparsed = java.security.cert.CertificateFactory.getInstance("X.509")
            .generateCertificate(cert.encoded.inputStream()) as X509Certificate
        assertEquals(cert, reparsed)
    }
}