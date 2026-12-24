// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue

/** 出站事件可靠链路的纯 JVM 用例：帧编解码与退避策略。 */
class OutboxProtocolTest {
    @Test
    fun `event frame carries stable eventId`() {
        val json =
            FrameCodec.encodeEvent(
                EventFrame("notification_posted", mapOf("packageName" to "com.example"), eventId = "evt-1"),
            )
        val parsed = FrameCodec.parseText(json)
        assertIs<FrameCodec.ParsedFrame.Event>(parsed)
        assertEquals("evt-1", parsed.frame.eventId)
        assertEquals("notification_posted", parsed.frame.event)
        assertEquals("com.example", parsed.frame.payload["packageName"])
    }

    @Test
    fun `event frame without eventId stays backward compatible`() {
        val json = FrameCodec.encodeEvent(EventFrame("screen_state", mapOf("state" to "on")))
        assertTrue(!json.contains("eventId"))
        val parsed = FrameCodec.parseText(json)
        assertIs<FrameCodec.ParsedFrame.Event>(parsed)
        assertEquals(null, parsed.frame.eventId)
    }

    @Test
    fun `ack frame parses eventId and duplicate flag`() {
        val parsed =
            FrameCodec.parseText(
                """{"type":"ack","sourceId":"device-1","eventId":"evt-9","receivedAt":123,"duplicate":true}""",
            )
        assertIs<FrameCodec.ParsedFrame.Ack>(parsed)
        assertEquals("evt-9", parsed.frame.eventId)
        assertEquals("device-1", parsed.frame.sourceId)
        assertEquals(123L, parsed.frame.receivedAt)
        assertTrue(parsed.frame.duplicate)
    }

    @Test
    fun `retry delay grows exponentially and caps`() {
        assertEquals(0L, OutboxPolicy.retryDelayMs(0))
        assertEquals(2_000L, OutboxPolicy.retryDelayMs(1))
        assertEquals(4_000L, OutboxPolicy.retryDelayMs(2))
        assertEquals(8_000L, OutboxPolicy.retryDelayMs(3))
        assertEquals(5 * 60_000L, OutboxPolicy.retryDelayMs(20))
    }

    @Test
    fun `event ttl keeps fresh events and expires stale ones`() {
        val now = 10_000_000_000L
        // 恰好等于 TTL 仍可补发，超过才过期。
        assertEquals(false, OutboxPolicy.isExpired(now - OutboxPolicy.EVENT_TTL_MS, now))
        assertEquals(true, OutboxPolicy.isExpired(now - OutboxPolicy.EVENT_TTL_MS - 1, now))
        assertEquals(false, OutboxPolicy.isExpired(now - 60_000L, now))
        // 时钟回拨（createdAt 在未来）不应误判为过期。
        assertEquals(false, OutboxPolicy.isExpired(now + 60_000L, now))
    }
}
