// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * PngSize.of 的纯 JVM 单测：只构造 PNG 头字节，不依赖 Bitmap/android.*。
 * 覆盖 IHDR 宽高偏移（签名 8 + 长度 4 + "IHDR" 4 → 宽在 16、高在 20）。
 *
 * 历史：契约里魔数曾写成 `png[0].toInt() == 0x89`，Byte 有符号扩展使 0x89 变 -119，
 * 合法 PNG 一律返回 null；已由主控修为 `(png[0].toInt() and 0xFF) == 0x89`（回归用例见下）。
 */
class PngSizeTest {
    @Test
    fun `reads 1x1 header`() {
        assertEquals(1 to 1, PngSize.of(pngHeader(1, 1)))
    }

    @Test
    fun `reads 720x1600 header`() {
        assertEquals(720 to 1600, PngSize.of(pngHeader(720, 1600)))
    }

    @Test
    fun `zero dimensions return null`() {
        assertNull(PngSize.of(pngHeader(0, 0)))
    }

    @Test
    fun `non png magic returns null`() {
        val bytes = pngHeader(720, 1600)
        bytes[0] = 0x42 // 破坏 0x89
        assertNull(PngSize.of(bytes))
    }

    @Test
    fun `shorter than 24 bytes returns null`() {
        assertNull(PngSize.of(pngHeader(720, 1600).copyOf(23)))
        assertNull(PngSize.of(ByteArray(0)))
    }

    /** 最小 PNG 头：8 字节签名 + 4 字节 IHDR 长度 + 4 字节 "IHDR" + 宽 4 + 高 4。 */
    private fun pngHeader(
        width: Int,
        height: Int,
    ): ByteArray {
        val header = ByteArray(24)
        val signature =
            byteArrayOf(
                0x89.toByte(),
                0x50.toByte(),
                0x4E.toByte(),
                0x47.toByte(),
                0x0D.toByte(),
                0x0A.toByte(),
                0x1A.toByte(),
                0x0A.toByte(),
            )
        for (i in signature.indices) header[i] = signature[i]
        header[11] = 13 // IHDR 数据长度（大端 0x0000000D）
        header[12] = 0x49.toByte() // 'I'
        header[13] = 0x48.toByte() // 'H'
        header[14] = 0x44.toByte() // 'D'
        header[15] = 0x52.toByte() // 'R'
        writeInt(header, 16, width)
        writeInt(header, 20, height)
        return header
    }

    private fun writeInt(
        target: ByteArray,
        offset: Int,
        value: Int,
    ) {
        target[offset] = (value ushr 24 and 0xFF).toByte()
        target[offset + 1] = (value ushr 16 and 0xFF).toByte()
        target[offset + 2] = (value ushr 8 and 0xFF).toByte()
        target[offset + 3] = (value and 0xFF).toByte()
    }
}
