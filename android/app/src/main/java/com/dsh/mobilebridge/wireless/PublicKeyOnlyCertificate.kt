// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import java.security.PublicKey
import java.security.cert.Certificate
import java.security.cert.CertificateEncodingException
import java.security.cert.CertificateException

/**
 * 只承载公钥的 [Certificate] 占位实现（无 DER、不可验签）。
 *
 * 背景：libadb 的明文 TCP 认证也要一个非空 Certificate——KeyPair.getPublicKey() 直接取
 * certificate.getPublicKey()，并把该公钥编成 ADB 私有格式发给 adbd（AUTH_RSAPUBLICKEY），
 * 随后用私钥签 nonce。整条明文链路从不序列化证书；只有 TLS（SslUtils 强转 X509Certificate）
 * 才需要真证书。
 *
 * 而部分平台（如 EMUI 10）把旧版 BouncyCastle 放在 boot classpath，遮蔽 APK 自带的新版：
 * bcpkix 的 JcaContentSignerBuilder 静态初始化引用 EdECObjectIdentifiers 时直接
 * NoClassDefFoundError，X509 自签名根本做不出来。这类设备上没有系统级「无线调试」，
 * TLS 路径本来就不可达，明文 TCP（legacy 自启）是唯一路线 —— 用本占位即可；
 * 若在这种设备上强行走 TLS，会在 getEncoded()/X509 强转处得到明确异常。
 *
 * 注：Android 的 Certificate 桩与标准 JDK 不同——构造器带 type 参数、getType() final、
 * getPublicKey()/toString() 是 abstract，这里按 Android 签名实现。
 */
class PublicKeyOnlyCertificate(private val key: PublicKey) : Certificate("X509") {
    override fun getPublicKey(): PublicKey = key

    override fun getEncoded(): ByteArray =
        throw CertificateEncodingException("identity has no X509 certificate (platform BouncyCastle unavailable); TLS pairing not usable, legacy plaintext TCP only")

    override fun verify(key: PublicKey?) = throw CertificateException(NO_CERT)

    override fun verify(key: PublicKey?, provider: String?) = throw CertificateException(NO_CERT)

    override fun toString(): String = "PublicKeyOnlyCertificate(${key.algorithm}, ${key.format})"

    companion object {
        private const val NO_CERT = "identity has no X509 certificate (see PublicKeyOnlyCertificate)"
    }
}