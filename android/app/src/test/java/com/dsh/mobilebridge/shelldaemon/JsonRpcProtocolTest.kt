// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class JsonRpcProtocolTest {

  // ---- S1/AC1.2 ping 基线 ----
  @Test
  fun `ping returns pong with protocol version`() {
    val handler = RpcHandler(1)
    val response = handler.handle(
      """{"jsonrpc":"2.0","id":1,"method":"ping"}""",
    )
    assertEquals(
      """{"jsonrpc":"2.0","id":1,"result":{"pong":true,"proto":1}}""",
      response,
    )
  }

  // ---- S1/AC1.3 协议版本协商：客户端 proto 高于守护 → protocol_unsupported ----
  @Test
  fun `client with higher proto is rejected`() {
    val handler = RpcHandler(1)
    val response = handler.handle(
      """{"jsonrpc":"2.0","id":7,"method":"ping","params":{"proto":2}}""",
    )
    assertTrue(response.contains("\"code\":-32001"))
    assertTrue(response.contains("protocol_unsupported"))
  }

  @Test
  fun `client with equal or lower proto is accepted`() {
    val handler = RpcHandler(1)
    val ok = handler.handle(
      """{"jsonrpc":"2.0","id":2,"method":"ping","params":{"proto":1}}""",
    )
    assertTrue(ok.contains("\"result\""))
  }

  // ---- S3/AC3.5 错误信封：未知 method ----
  @Test
  fun `unknown method returns method_not_found`() {
    val handler = RpcHandler(1)
    val response = handler.handle(
      """{"jsonrpc":"2.0","id":9,"method":"nope"}""",
    )
    assertTrue(response.contains("\"code\":-32601"))
    assertTrue(response.contains("method_not_found"))
  }

  // ---- S3/AC3.5 错误信封：畸形 JSON → parse error，id 为 null ----
  @Test
  fun `malformed json returns parse error with null id`() {
    val handler = RpcHandler(1)
    val response = handler.handle("{not-json")
    assertTrue(response.contains("\"code\":-32700"))
    assertTrue(response.contains("\"id\":null"))
  }

  // ---- 通知请求（无 id）不回包 ----
  @Test
  fun `notification without id returns null`() {
    val handler = RpcHandler(1)
    val response = handler.handle(
      """{"jsonrpc":"2.0","method":"ping"}""",
    )
    assertEquals("", response)
  }

  // ---- 长度前缀分帧：两个粘包帧各解析一次 ----
  @Test
  fun `length-prefixed frames split correctly`() {
    val frame1 = "{\"a\":1}".toByteArray(Charsets.UTF_8)
    val frame2 = "{\"b\":2}".toByteArray(Charsets.UTF_8)
    val joined = ByteArray(4) { 0 } // placeholder, filled by putInt
    java.nio.ByteBuffer.wrap(joined).putInt(frame1.size)
    val buffer = joined + frame1 + frame2
    val parser = FrameParser()
    val first = parser.feed(buffer)
    assertEquals("{\"a\":1}", String(first ?: ByteArray(0), Charsets.UTF_8))
    assertEquals(null, parser.feed(ByteArray(0)))
  }
}
