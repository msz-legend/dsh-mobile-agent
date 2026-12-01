// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 会话列表 RPC 解析契约：形状取自 Web UI 自己在用的 `POST /api/session/list`。
 * 解析失败必须抛 [SessionListFetcher.FetchException]，让调用方安静回落到缓存。
 */
class SessionListFetcherTest {

    private fun envelope(items: String) =
        """{"type":"server-response","rpcId":"r1","result":{"ok":true,"value":{"items":$items}}}"""

    @Test
    fun `parse reads title from projections values`() {
        val text = envelope(
            """[
              {"sessionId":"session-1","updatedAt":1700000000000,"running":true,
               "projections":{"values":{"title":"修复冷启动"}}},
              {"sessionId":"session-2","updatedAt":1700000005000,
               "projections":{"values":{"title":"第二个会话"}}}
            ]"""
        )
        val parsed = SessionListFetcher.parse(text)
        assertEquals(2, parsed.size)
        assertEquals("session-2", parsed[0].sessionId) // 按 updatedAt 倒序
        assertEquals("第二个会话", parsed[0].title)
        assertEquals("修复冷启动", parsed[1].title)
        assertTrue(parsed[1].running)
    }

    @Test
    fun `parse tolerates missing projections and ids`() {
        val text = envelope("""[{"sessionId":"session-1"},{"title":"no id"},{"sessionId":"session-2","blank":true}]""")
        val parsed = SessionListFetcher.parse(text)
        assertEquals(2, parsed.size)
        assertEquals("", parsed.first { it.sessionId == "session-1" }.title)
        assertTrue(parsed.first { it.sessionId == "session-2" }.blank)
    }

    @Test
    fun `parse returns empty when items absent`() {
        assertEquals(0, SessionListFetcher.parse("""{"result":{"ok":true,"value":{}}}""").size)
    }

    @Test
    fun `parse caps to limit`() {
        val items = (0 until 10).joinToString(",") {
            """{"sessionId":"session-$it","updatedAt":${1_700_000_000_000L - it}}"""
        }
        assertEquals(3, SessionListFetcher.parse(envelope("[$items]"), limit = 3).size)
    }

    @Test(expected = SessionListFetcher.FetchException::class)
    fun `non json response fails`() {
        SessionListFetcher.parse("<html>502</html>")
    }

    @Test(expected = SessionListFetcher.FetchException::class)
    fun `rpc failure fails`() {
        SessionListFetcher.parse("""{"result":{"ok":false,"error":"unauthorized"}}""")
    }

    @Test(expected = SessionListFetcher.FetchException::class)
    fun `missing result fails`() {
        SessionListFetcher.parse("""{"type":"server-response"}""")
    }
}
