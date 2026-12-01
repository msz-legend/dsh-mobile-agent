// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 会话缓存契约：只存元数据、5 分钟 TTL、跳过空白/子代理会话，脏数据一律当空。
 * 原生首屏必须「永远能画出来」，所以任何解析失败都不能抛异常。
 */
class SessionCacheTest {

    private val now = 1_700_000_000_000L

    private fun summary(
        id: String,
        title: String = "标题",
        updatedAt: Long = now - 30_000L,
        running: Boolean = false,
        blank: Boolean = false,
    ) = SessionCache.SessionSummary(id, title, updatedAt, running, blank)

    @Test
    fun `serialize then parse round-trips metadata`() {
        val items = listOf(summary("session-1"), summary("session-2", "第二个", now - 60_000L))
        val parsed = SessionCache.parse(SessionCache.serialize(items))

        assertEquals(2, parsed.size)
        // serialize 按 updatedAt 倒序
        assertEquals("session-1", parsed[0].sessionId)
        assertEquals("第二个", parsed[1].title)
    }

    @Test
    fun `parse tolerates garbage without throwing`() {
        assertEquals(0, SessionCache.parse(null).size)
        assertEquals(0, SessionCache.parse("").size)
        assertEquals(0, SessionCache.parse("not json").size)
        assertEquals(0, SessionCache.parse("""{"a":1}""").size)
        // 缺 sessionId 的条目被丢掉，好的保留
        assertEquals(1, SessionCache.parse("""[{"title":"x"},{"sessionId":"session-ok","updatedAt":5}]""").size)
    }

    @Test
    fun `isUsable skips blank subagent and stale entries`() {
        assertTrue(SessionCache.isUsable(summary("session-1"), now))
        assertFalse(SessionCache.isUsable(summary("session-1", blank = true), now))
        assertFalse(SessionCache.isUsable(summary("session-sub-123"), now))
        // 一周内仍可展示（首屏要能点回旧会话），超过才算垃圾
        assertTrue(SessionCache.isUsable(summary("session-1", updatedAt = now - 3 * 86_400_000L), now))
        assertFalse(SessionCache.isUsable(summary("session-1", updatedAt = now - SessionCache.MAX_AGE_MS - 1), now))
        // 轻微未来时间（时钟漂移）仍可用
        assertTrue(SessionCache.isUsable(summary("session-1", updatedAt = now + 10_000L), now))
        // 明显未来时间（脏数据）不可用
        assertFalse(SessionCache.isUsable(summary("session-1", updatedAt = now + 120_000L), now))
    }

    @Test
    fun `isFresh marks only recent entries as live`() {
        assertTrue(SessionCache.isFresh(summary("session-1"), now))
        assertFalse(SessionCache.isFresh(summary("session-1", updatedAt = now - SessionCache.FIELD_TTL_MS - 1), now))
    }

    @Test
    fun `recent filters then sorts newest first and caps limit`() {
        val items = listOf(
            summary("session-old", updatedAt = now - 120_000L),
            summary("session-new", updatedAt = now - 1_000L),
            summary("session-blank", blank = true),
            summary("session-mid", updatedAt = now - 60_000L),
        )
        val recent = SessionCache.recent(items, now, limit = 2)
        assertEquals(listOf("session-new", "session-mid"), recent.map { it.sessionId })
    }

    @Test
    fun `serialize keeps only the newest MAX_SESSIONS entries`() {
        val many = (0 until SessionCache.MAX_SESSIONS + 25).map {
            summary("session-$it", updatedAt = now - it * 1_000L)
        }
        val parsed = SessionCache.parse(SessionCache.serialize(many))
        assertEquals(SessionCache.MAX_SESSIONS, parsed.size)
        assertEquals("session-0", parsed.first().sessionId)
    }

    @Test
    fun `displayTitle falls back to a stable placeholder`() {
        assertEquals("真实标题", SessionCache.displayTitle(summary("session-1", "真实标题")))
        assertEquals("会话 abcdef12", SessionCache.displayTitle(summary("session-abcdef12", "  ")))
    }

    @Test
    fun `displayRelative renders human readable ages`() {
        assertEquals("", SessionCache.displayRelative(0L, now))
        assertEquals("刚刚", SessionCache.displayRelative(now - 10_000L, now))
        assertEquals("5 分钟前", SessionCache.displayRelative(now - 5 * 60_000L, now))
        assertEquals("3 小时前", SessionCache.displayRelative(now - 3 * 3_600_000L, now))
        assertEquals("2 天前", SessionCache.displayRelative(now - 2 * 86_400_000L, now))
    }
}
