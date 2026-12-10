// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * 守护握手鉴权原语（S1）。纯 JVM（不 import android.*），JVM 单测直接跑。
 *
 * 双向身份验证：两端各持同一 token，各自对「方向前缀 | 自己的 nonce | 对方的 nonce」
 * 计算 HMAC-SHA256。方向前缀（s| / c|）防反射攻击——一端的证明不能在另一端重放。
 * token 本身永不上线，抓包只能看到 nonce 与 HMAC 证明。
 */
object DaemonAuth {
  const val SCHEME = "hmac-sha256"

  /** 握手 nonce 的合法长度（hex 字符数）。 */
  const val NONCE_MIN_CHARS = 16
  const val NONCE_MAX_CHARS = 64

  // 与 PC 侧 lib/shell-daemon.js 的 assertDaemonToken（/^[0-9a-f]{32,128}$/）严格对齐：
  // token 统一小写 hex，两端不会因为大小写差异互认失败。
  private val TOKEN_PATTERN = Regex("^[0-9a-f]{32,128}$")
  private val HEX = "0123456789abcdef"
  private val random = SecureRandom()

  /** token：32-128 个小写 hex 字符（PC 侧生成后经配对链路下发）。 */
  fun isValidToken(token: String): Boolean = TOKEN_PATTERN.matches(token)

  /** nonce：[NONCE_MIN_CHARS]-[NONCE_MAX_CHARS] 个 hex 字符。 */
  fun isValidNonce(nonce: String): Boolean {
    if (nonce.length !in NONCE_MIN_CHARS..NONCE_MAX_CHARS) return false
    return nonce.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }
  }

  /** [byteCount] 字节加密随机数的小写 hex（默认 16 字节 = 32 hex）。 */
  fun randomHex(byteCount: Int = 16): String {
    require(byteCount > 0) { "byteCount must be positive" }
    val bytes = ByteArray(byteCount)
    random.nextBytes(bytes)
    return hex(bytes)
  }

  /** HMAC-SHA256(token, message) 的小写 hex；key = token 的 ASCII 字节。 */
  fun proof(token: String, message: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(token.toByteArray(Charsets.US_ASCII), "HmacSHA256"))
    return hex(mac.doFinal(message.toByteArray(Charsets.UTF_8)))
  }

  /** 守护身份证明：证明守护确实持有 token（防本机冒名监听 43110）。 */
  fun serverProof(token: String, serverNonce: String, clientNonce: String): String =
    proof(token, "s|" + serverNonce + "|" + clientNonce)

  /** 客户端身份证明：证明客户端确实持有 token。 */
  fun clientProof(token: String, clientNonce: String, serverNonce: String): String =
    proof(token, "c|" + clientNonce + "|" + serverNonce)

  /**
   * 常量时间比较：expected/actual 各自先与 token 再做一次 HMAC 后用
   * [MessageDigest.isEqual] 比较（相等性不变，比较长度恒为 64 hex，不泄漏长度差异）。
   */
  fun verify(token: String, expected: String, actual: String): Boolean =
    MessageDigest.isEqual(
      proof(token, expected).toByteArray(Charsets.US_ASCII),
      proof(token, actual).toByteArray(Charsets.US_ASCII),
    )

  private fun hex(bytes: ByteArray): String {
    val builder = StringBuilder(bytes.size * 2)
    for (byte in bytes) {
      val value = byte.toInt() and 0xFF
      builder.append(HEX[value ushr 4])
      builder.append(HEX[value and 0x0F])
    }
    return builder.toString()
  }
}
