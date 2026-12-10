// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 长度前缀分帧（4 字节大端）—— 与 ShadowAuto / 常见 app_process 守护约定一致。
 *
 * 设计要点：
 * - feed() 每次最多吐一帧，未成帧的字节留在内部缓冲，调用方按需继续喂；
 * - 声明长度头在读到时立即校验上限（S5）：声明长度超限的帧不可能通过继续累积自愈成合法帧
 *   （超限帧只会越积越多），所以可以立即拒绝；真正的防 OOM 护栏仍是累计缓冲上限——
 *   长度头合法但实际负载超限（或错位把负载当头）时，靠累计缓冲超过 maxFrameBytes 兜底。
 */
class ProtocolException(message: String) : Exception(message)

class FrameParser(private val maxFrameBytes: Int = DEFAULT_MAX_FRAME_BYTES) {
  private var buffer = ByteArray(0)

  /** 缓冲中尚未成帧的字节数（用于空闲回收/日志）。 */
  val pending: Int get() = buffer.size

  /**
   * 喂入一块数据，返回其中第一帧的完整载荷（不含长度头）；不足一帧时返回 null。
   *
   * @throws ProtocolException 累计缓冲超过 [maxFrameBytes]（对方声明/实际负载过大）。
   */
  fun feed(chunk: ByteArray): ByteArray? {
    if (chunk.isNotEmpty()) {
      buffer = if (buffer.isEmpty()) chunk.copyOf() else concat(buffer, chunk)
      if (buffer.size > maxFrameBytes) {
        buffer = ByteArray(0)
        throw ProtocolException("frame exceeds " + maxFrameBytes + " bytes")
      }
    }
    if (buffer.size < HEADER_BYTES) return null
    val length = readInt(buffer, 0)
    if (length < 0) {
      buffer = ByteArray(0)
      throw ProtocolException("negative frame length " + length)
    }
    // S5：HEADER_BYTES + length 在 length 很大时会整型溢出为负，绕过下面的长度检查
    // 并让 copyOfRange 抛出莫名其妙的异常。声明超限的帧立即拒绝（见类注释）。
    if (length > maxFrameBytes) {
      buffer = ByteArray(0)
      throw ProtocolException("declared frame length " + length + " exceeds max " + maxFrameBytes)
    }
    if (buffer.size < HEADER_BYTES + length) return null
    val frame = buffer.copyOfRange(HEADER_BYTES, HEADER_BYTES + length)
    buffer = buffer.copyOfRange(HEADER_BYTES + length, buffer.size)
    return frame
  }

  private fun concat(left: ByteArray, right: ByteArray): ByteArray {
    val merged = ByteArray(left.size + right.size)
    System.arraycopy(left, 0, merged, 0, left.size)
    System.arraycopy(right, 0, merged, left.size, right.size)
    return merged
  }

  companion object {
    const val HEADER_BYTES = 4
    const val DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024

    fun readInt(bytes: ByteArray, offset: Int): Int {
      return ((bytes[offset].toInt() and 0xFF) shl 24) or
        ((bytes[offset + 1].toInt() and 0xFF) shl 16) or
        ((bytes[offset + 2].toInt() and 0xFF) shl 8) or
        (bytes[offset + 3].toInt() and 0xFF)
    }

    /** 给载荷加长度头，供服务端写回时使用。 */
    fun frame(payload: ByteArray): ByteArray {
      val framed = ByteArray(HEADER_BYTES + payload.size)
      framed[0] = ((payload.size ushr 24) and 0xFF).toByte()
      framed[1] = ((payload.size ushr 16) and 0xFF).toByte()
      framed[2] = ((payload.size ushr 8) and 0xFF).toByte()
      framed[3] = (payload.size and 0xFF).toByte()
      System.arraycopy(payload, 0, framed, HEADER_BYTES, payload.size)
      return framed
    }
  }
}
