// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.nio.ByteBuffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.fail
import org.junit.Test

/**
 * S5 回归：长度头声明的帧长度超限时立即抛 ProtocolException。
 * 覆盖两条路径：整型溢出（HEADER_BYTES + length 溢出为负）与普通超限。
 */
class FrameParserTest {
    @Test
    fun `int max declared length raises protocol exception instead of overflow`() {
        val parser = FrameParser()
        val header = ByteArray(FrameParser.HEADER_BYTES)
        ByteBuffer.wrap(header).putInt(Int.MAX_VALUE)
        try {
            parser.feed(header)
            fail("expected ProtocolException")
        } catch (error: ProtocolException) {
            assertEquals(0, parser.pending)
        }
    }

    @Test
    fun `declared length slightly above max raises protocol exception`() {
        val parser = FrameParser(maxFrameBytes = 64)
        val header = ByteArray(FrameParser.HEADER_BYTES)
        ByteBuffer.wrap(header).putInt(65)
        try {
            parser.feed(header)
            fail("expected ProtocolException")
        } catch (error: ProtocolException) {
            assertEquals(0, parser.pending)
        }
    }

    @Test
    fun `declared length within max still buffers until frame complete`() {
        val parser = FrameParser(maxFrameBytes = 64)
        val payload = "abc".toByteArray(Charsets.UTF_8)
        assertNull(parser.feed(ByteBuffer.allocate(4).putInt(payload.size).array()))
        val frame = parser.feed(payload)
        assertEquals("abc", String(frame ?: ByteArray(0), Charsets.UTF_8))
    }
}