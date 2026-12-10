// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.Context
import android.os.Build
import android.util.Log
import com.dsh.mobilebridge.SecurePrefsProvider
import org.bouncycastle.asn1.x500.X500Name
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder
import java.io.ByteArrayInputStream
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.util.Date
import java.util.concurrent.TimeUnit

/**
 * ADB 无线调试用的客户端身份：一把 RSA 私钥 + 一张自签名证书。
 *
 * ADB 的 TLS 配对要求客户端用证书里的公钥签名（公钥同时会以 "adb-label" 形式发给对方存进
 * ~/.android/adbkey 列表），所以证书与私钥必须长期稳定：一旦换新，已配对关系作废，
 * 用户必须重新输入配对码。这里把两者都放进 EncryptedSharedPreferences。
 *
 * 生成用 BouncyCastle（bcpkix 现有依赖）：Android 的 JCA 没有直接生成 X509v3 证书的 API。
 */
class AdbIdentityStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = SecurePrefsProvider.appPrefs(appContext)

    data class Identity(
        val privateKey: PrivateKey,
        val certificate: Certificate,
        val deviceName: String,
    )

    /** 读取已保存的身份；没有或损坏时生成一份并落盘。 */
    fun loadOrCreate(): Identity {
        val storedKey = prefs.getString(KEY_PRIVATE, null)
        val storedCert = prefs.getString(KEY_CERT, null)
        if (storedKey != null && storedCert != null) {
            runCatching { decode(storedKey, storedCert) }.getOrNull()?.let { return it }
            Log.w(TAG, "stored adb identity is unreadable, regenerating")
        }
        return generateAndStore()
    }

    private fun decode(keyB64: String, certB64: String): Identity {
        val keyBytes = java.util.Base64.getDecoder().decode(keyB64)
        val certBytes = java.util.Base64.getDecoder().decode(certB64)
        val privateKey = KeyFactory.getInstance("RSA").generatePrivate(PKCS8EncodedKeySpec(keyBytes))
        val certificate = CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(certBytes))
        return Identity(privateKey, certificate, deviceName())
    }

    private fun generateAndStore(): Identity {
        val generator = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }
        val pair = generator.generateKeyPair()
        val subject = X500Name("CN=dsh-mobile-bridge")
        val notBefore = Date(System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1))
        val notAfter = Date(System.currentTimeMillis() + TimeUnit.DAYS.toMillis(3650))
        val serial = BigInteger(160, java.security.SecureRandom()).abs()
        val builder = JcaX509v3CertificateBuilder(subject, serial, notBefore, notAfter, subject, pair.public)
        val signer = JcaContentSignerBuilder("SHA256withRSA").build(pair.private)
        val certificate = JcaX509CertificateConverter().getCertificate(builder.build(signer))

        val identity = Identity(pair.private, certificate, deviceName())
        prefs.edit()
            .putString(KEY_PRIVATE, java.util.Base64.getEncoder().encodeToString(pair.private.encoded))
            .putString(KEY_CERT, java.util.Base64.getEncoder().encodeToString(certificate.encoded))
            .apply()
        return identity
    }

    /** ADB 里显示的名字；限制长度避免超出 adb 端 64 字节的 label。 */
    private fun deviceName(): String {
        val model = (Build.MODEL ?: "android").trim().ifEmpty { "android" }
        return ("dsh-" + model).take(60)
    }

    companion object {
        private const val TAG = "AdbIdentityStore"
        private const val KEY_PRIVATE = "adb_identity_pkcs8"
        private const val KEY_CERT = "adb_identity_cert_der"
    }
}
