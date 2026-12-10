// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 长度前缀分帧（4 字节大端）—— 与 ShadowAuto / 常见 app_process 守护约定一致。
 *
 * 设计要点：
 * - feed() 每次最多吐一帧，未成帧的字节留在内部缓冲，调用方按需继续喂；
 * - **不**在读到长度头时立即校验上限：长度头可能是粘包错位（例如调用方把两帧拼错），
 *   立即报错会把"再等更多字节就能自愈"的解析路径直接判死。真正的护栏是累计缓冲上限，
 *   超过 maxFrameBytes 才抛 ProtocolException，从而既防 OOM 又允许错位后继续累积。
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
