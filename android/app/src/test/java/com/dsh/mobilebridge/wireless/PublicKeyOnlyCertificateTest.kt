// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.cert.CertificateEncodingException

class PublicKeyOnlyCertificateTest {
    private val pair = KeyPairGenerator.getInstance("RSA").apply { initialize(1024) }.generateKeyPair()

    @Test
    fun exposesPublicKeyForLegacyAuth() {
        val cert = PublicKeyOnlyCertificate(pair.public)
        assertSame(pair.public, cert.publicKey)
        // libadb 明文认证只取公钥：这里必须能拿到同一个 RSAPublicKey
        assertEquals("RSA", cert.publicKey.algorithm)
    }

    @Test
    fun serializationAndVerificationFailLoudly() {
        val cert = PublicKeyOnlyCertificate(pair.public)
        try {
            cert.encoded
            fail("getEncoded must throw: no DER exists")
        } catch (expected: CertificateEncodingException) {
            assertTrue(expected.message!!.contains("plaintext"))
        }
        try {
            cert.verify(pair.public)
            fail("verify must throw: not a real certificate")
        } catch (expected: Exception) {
            // CertificateException on Android, signature-wise incompatible variants elsewhere
            assertTrue(expected.javaClass.name.contains("Certificate"))
        }
    }
}