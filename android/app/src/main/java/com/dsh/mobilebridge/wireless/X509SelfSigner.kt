// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.PrivateKey
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.Certificate
import java.security.cert.CertificateFactory
import java.security.interfaces.RSAPublicKey
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * 纯 JDK 的 X509 v3 自签名证书生成器（不依赖 BouncyCastle）。
 *
 * 为什么不用 BouncyCastle：Android 的 boot classpath 自带一份精简版 org.bouncycastle，
 * 它优先于 APK 里的 bcprov/bcpkix 被加载。bcpkix 的 JcaContentSignerBuilder 静态初始化要解析
 * org.bouncycastle.asn1.edec.EdECObjectIdentifiers（较新 BC 才有的类），在 ColorOS/Android 17
 * 上直接抛 NoClassDefFoundError，自签名证书根本做不出来 → TLS 配对必然失败（实测）。
 * 证书结构本身很简单，手写 DER 比引第三方更可控，也顺带让 App 少一个运行时依赖。
 *
 * 生成的是 ADB TLS 认证需要的最小证书：CN + RSA SPKI + SHA256withRSA 签名，无扩展项。
 * ADB 只校验「证书里的公钥 == 认证用的公钥」，不解析扩展，所以不需要 SAN/BasicConstraints。
 */
object X509SelfSigner {

    private const val TAG_OID_SHA256_RSA = "1.2.840.113549.1.1.11"
    private const val OID_COMMON_NAME = "2.5.4.3"

    /**
     * 生成自签名证书。[commonName] 会进 subject 与 issuer（ADB 只用公钥，名字仅供排查）。
     * [validityDays] 默认 10 年，避免设备长期离线后证书过期导致配对关系失效。
     */
    fun create(
        publicKey: PublicKey,
        privateKey: PrivateKey,
        commonName: String = "dsh-mobile-bridge",
        validityDays: Long = 3650,
        now: Date = Date(),
    ): Certificate {
        require(publicKey is RSAPublicKey) { "only RSA keys are supported for ADB TLS auth" }

        val serial = BigInteger(160, SecureRandom()).abs().max(BigInteger.ONE)
        val notBefore = Date(now.time - ONE_DAY_MS)
        val notAfter = Date(now.time + validityDays * ONE_DAY_MS)

        val algorithm = derSequence(derOid(TAG_OID_SHA256_RSA), derNull())
        val name = derName(commonName)
        val validity = derSequence(derUtcTime(notBefore), derUtcTime(notAfter))

        val tbs = derSequence(
            // version: [0] EXPLICIT INTEGER 2  (v3)
            derExplicit(0, derInteger(BigInteger.valueOf(2))),
            derInteger(serial),
            algorithm,
            name,
            validity,
            name,
            // SubjectPublicKeyInfo：RSAPublicKey.getEncoded() 本身就是 DER SPKI
            publicKey.encoded,
        )

        val signature = Signature.getInstance("SHA256withRSA").run {
            initSign(privateKey)
            update(tbs)
            sign()
        }
        val certificateDer = derSequence(
            tbs,
            algorithm,
            // BIT STRING：首字节 0x00 表示无 unused bits
            derBitString(signature),
        )

        // 用平台 CertificateFactory 解析回来：既做自检，也保证返回类型是标准 X509Certificate
        return CertificateFactory.getInstance("X.509")
            .generateCertificate(certificateDer.inputStream())
    }

    // ---- DER 编码 ----

    private const val ONE_DAY_MS = 24L * 60 * 60 * 1000

    private fun derSequence(vararg parts: ByteArray): ByteArray = tlv(0x30, parts.concat())

    private fun derSet(vararg parts: ByteArray): ByteArray = tlv(0x31, parts.concat())

    private fun derExplicit(tag: Int, content: ByteArray): ByteArray = tlv(0xA0 or tag, content)

    private fun derNull(): ByteArray = byteArrayOf(0x05, 0x00)

    private fun derInteger(value: BigInteger): ByteArray = tlv(0x02, value.toByteArray())

    private fun derUtf8(text: String): ByteArray = tlv(0x0C, text.toByteArray(Charsets.UTF_8))

    private fun derBitString(content: ByteArray): ByteArray =
        tlv(0x03, byteArrayOf(0x00) + content)

    private fun derUtcTime(date: Date): ByteArray {
        val format = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return tlv(0x17, format.format(date).toByteArray(Charsets.US_ASCII))
    }

    /** RDNSequence：SEQUENCE { SET { SEQUENCE { OID CN, UTF8String value } } } */
    private fun derName(commonName: String): ByteArray =
        derSequence(derSet(derSequence(derOid(OID_COMMON_NAME), derUtf8(commonName))))

    private fun derOid(oid: String): ByteArray {
        val parts = oid.split(".").map { it.toLong() }
        require(parts.size >= 2) { "invalid OID: $oid" }
        val out = ByteArrayOutputStream()
        out.write((parts[0] * 40 + parts[1]).toInt())
        for (i in 2 until parts.size) {
            var value = parts[i]
            val chunk = ArrayList<Int>()
            chunk.add((value and 0x7F).toInt())
            value = value shr 7
            while (value > 0) {
                chunk.add(((value and 0x7F) or 0x80).toInt())
                value = value shr 7
            }
            for (j in chunk.indices.reversed()) out.write(chunk[j])
        }
        return tlv(0x06, out.toByteArray())
    }

    private fun tlv(tag: Int, value: ByteArray): ByteArray =
        byteArrayOf(tag.toByte()) + derLength(value.size) + value

    private fun derLength(length: Int): ByteArray {
        if (length < 0x80) return byteArrayOf(length.toByte())
        var value = length
        val bytes = ArrayList<Byte>()
        while (value > 0) {
            bytes.add(0, (value and 0xFF).toByte())
            value = value shr 8
        }
        return byteArrayOf((0x80 or bytes.size).toByte()) + bytes.toByteArray()
    }

    private fun Array<out ByteArray>.concat(): ByteArray {
        val out = ByteArrayOutputStream()
        for (part in this) out.write(part)
        return out.toByteArray()
    }
}