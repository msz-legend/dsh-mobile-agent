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
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.PrivateKey
import java.security.PublicKey
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Date
import java.util.concurrent.TimeUnit

/**
 * ADB 无线自启用的客户端身份：一把长期稳定的 RSA 密钥对（+ 可选的自签名 X509 证书）。
 *
 * - 明文 TCP（legacy 自启）只需要密钥对：adbd 拿公钥验 nonce 签名，不碰证书 DER。
 * - TLS 配对（A11+ 无线调试）才必须要证书，且必须与私钥配对（公钥从证书里取）。
 *
 * 证书用 BouncyCastle 生成，但部分平台（EMUI 10 等）的 boot classpath 内嵌旧版 BC，
 * 会遮蔽 APK 自带的新版并让 JcaContentSignerBuilder 初始化失败（NoClassDefFoundError）。
 * 因此证书生成失败时降级为 certificate=null，由 [LibAdbTransport] 用 [PublicKeyOnlyCertificate]
 * 兜底走明文路径；这类设备本就没有系统级无线调试，TLS 路径不可达是平台限制而非缺陷。
 *
 * 密钥一旦换新，已保存的授权（adb_keys 里的公钥）作废，所以必须长期存储在同一
 * EncryptedSharedPreferences 里。
 */
class AdbIdentityStore(context: Context) {
    private val appContext = context.applicationContext
    private val prefs = SecurePrefsProvider.appPrefs(appContext)

    data class Identity(
        val privateKey: PrivateKey,
        val publicKey: PublicKey,
        val certificate: Certificate?,
        val deviceName: String,
    )

    /** 读取已保存的身份；没有或损坏时生成一份并落盘。 */
    fun loadOrCreate(): Identity {
        val storedKey = prefs.getString(KEY_PRIVATE, null)
        val storedPub = prefs.getString(KEY_PUBLIC, null)
        if (storedKey != null && storedPub != null) {
            val storedCert = prefs.getString(KEY_CERT, null)
            runCatching { decode(storedKey, storedPub, storedCert) }.getOrNull()?.let { return it }
            Log.w(TAG, "stored adb identity is unreadable, regenerating")
        }
        return generateAndStore()
    }

    private fun decode(keyB64: String, pubB64: String, certB64: String?): Identity {
        val factory = KeyFactory.getInstance("RSA")
        val privateKey = factory.generatePrivate(PKCS8EncodedKeySpec(b64Decode(keyB64)))
        val publicKey = factory.generatePublic(X509EncodedKeySpec(b64Decode(pubB64)))
        val certificate = certB64?.let {
            CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(b64Decode(it)))
        }
        return Identity(privateKey, publicKey, certificate, deviceName())
    }

    private fun generateAndStore(): Identity {
        val generator = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }
        val pair = generator.generateKeyPair()
        val certificate = runCatching { selfSign(pair) }
            .getOrElse { e ->
                // NoClassDefFoundError 是 Error：runCatching 能捕获 Throwable，别换成 catch(Exception)。
                Log.w(TAG, "X509 self-sign unavailable, falling back to plaintext-only identity", e)
                null
            }
        val editor = prefs.edit()
            .putString(KEY_PRIVATE, b64Encode(pair.private.encoded))
            .putString(KEY_PUBLIC, b64Encode(pair.public.encoded))
        if (certificate != null) {
            editor.putString(KEY_CERT, b64Encode(certificate.encoded))
        } else {
            editor.remove(KEY_CERT)
        }
        editor.apply()
        return Identity(pair.private, pair.public, certificate, deviceName())
    }

    private fun selfSign(pair: KeyPair): Certificate {
        val subject = X500Name("CN=dsh-mobile-bridge")
        val notBefore = Date(System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1))
        val notAfter = Date(System.currentTimeMillis() + TimeUnit.DAYS.toMillis(3650))
        val serial = BigInteger(160, java.security.SecureRandom()).abs()
        val builder = JcaX509v3CertificateBuilder(subject, serial, notBefore, notAfter, subject, pair.public)
        val signer = JcaContentSignerBuilder("SHA256withRSA").build(pair.private)
        return JcaX509CertificateConverter().getCertificate(builder.build(signer))
    }

    /** ADB 里显示的名字；限制长度避免超出 adb 端 64 字节的 label。 */
    private fun deviceName(): String {
        val model = (Build.MODEL ?: "android").trim().ifEmpty { "android" }
        return ("dsh-" + model).take(60)
    }

    private fun b64Encode(bytes: ByteArray): String = java.util.Base64.getEncoder().encodeToString(bytes)

    private fun b64Decode(text: String): ByteArray = java.util.Base64.getDecoder().decode(text)

    companion object {
        private const val TAG = "AdbIdentityStore"
        private const val KEY_PRIVATE = "adb_identity_pkcs8"
        private const val KEY_PUBLIC = "adb_identity_pub_der"
        private const val KEY_CERT = "adb_identity_cert_der"
    }
}