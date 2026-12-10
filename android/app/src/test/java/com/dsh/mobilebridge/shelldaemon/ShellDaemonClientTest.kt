// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.net.ServerSocket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * [ShellDaemonClient] 对真 ServerSocket 的端到端验证（不是 mock）：真连、真发帧、真读帧。
 * 覆盖：正常往返、握手、结构化错误透出、协议版本拒绝、链路不可达、连接复用。
 */
class ShellDaemonClientTest {

  private fun withDaemon(
    maxConnections: Int = 8,
    block: (port: Int) -> Unit,
  ) {
    val handler = RpcHandler().register("echo", RpcMethod { params -> params ?: JsonValue.Null })
    val server: ServerSocket = ShellDaemonMain.start(
      ShellDaemonMain.DaemonOptions(port = 0, proto = 1, maxConnections = maxConnections, debug = false),
      handler,
    )
    try {
      block(server.localPort)
    } finally {
      server.close()
    }
  }

  @Test
  fun pingRoundTripReturnsResultJson() = withDaemon { port ->
    ShellDaemonClient(port = port).use { client ->
      val result = client.call("ping")
      assertTrue(result, result.contains("\"pong\":true"))
      assertTrue(result, result.contains("\"proto\":1"))
    }
  }

  @Test
  fun handshakeReturnsProtocolVersion() = withDaemon { port ->
    ShellDaemonClient(port = port).use { client ->
      assertEquals(1, client.handshake())
      assertTrue(client.isConnected())
    }
  }

  @Test
  fun paramsAreForwardedVerbatim() = withDaemon { port ->
    ShellDaemonClient(port = port).use { client ->
      val result = client.call("echo", "{\"text\":\"hi\",\"n\":2}")
      assertEquals("{\"text\":\"hi\",\"n\":2}", result)
    }
  }

  @Test
  fun structuredErrorIsRaisedWithCodeAndName() = withDaemon { port ->
    ShellDaemonClient(port = port).use { client ->
      try {
        client.call("nope")
        fail("expected ShellDaemonException")
      } catch (error: ShellDaemonException) {
        assertEquals(RpcErrors.METHOD_NOT_FOUND, error.code)
        assertEquals("method_not_found", error.name)
      }
    }
  }

  @Test
  fun protocolVersionNegotiationRejectsTooNewClient() = withDaemon { port ->
    ShellDaemonClient(port = port).use { client ->
      try {
        client.call("ping", "{\"proto\":2}")
        fail("expected ShellDaemonException")
      } catch (error: ShellDaemonException) {
        assertEquals(RpcErrors.PROTOCOL_UNSUPPORTED, error.code)
        assertEquals("protocol_unsupported", error.name)
      }
    }
  }

  @Test
  fun unreachableDaemonReportsLinkFailure() {
    // 起一个再关掉，拿到一个几乎必然空闲的端口号。
    val probe = ServerSocket(0, 1, java.net.InetAddress.getByName("127.0.0.1"))
    val deadPort = probe.localPort
    probe.close()
    val client = ShellDaemonClient(port = deadPort, connectTimeoutMs = 500)
    try {
      client.call("ping")
      fail("expected ShellDaemonException")
    } catch (error: ShellDaemonException) {
      assertEquals(ShellDaemonException.CODE_UNREACHABLE, error.code)
      assertEquals("daemon_unavailable", error.name)
    } finally {
      client.close()
    }
  }

  @Test
  fun connectionIsReusedAcrossCalls() = withDaemon(maxConnections = 1) { port ->
    ShellDaemonClient(port = port).use { client ->
      assertNotNull(client.call("ping"))
      assertNotNull(client.call("ping"))
      assertNotNull(client.call("ping"))
    }
  }

  @Test
  fun closeThenCallReconnects() = withDaemon { port ->
    val client = ShellDaemonClient(port = port)
    try {
      assertNotNull(client.call("ping"))
      client.close()
      assertTrue(!client.isConnected())
      assertNotNull(client.call("ping"))
    } finally {
      client.close()
    }
  }
}
