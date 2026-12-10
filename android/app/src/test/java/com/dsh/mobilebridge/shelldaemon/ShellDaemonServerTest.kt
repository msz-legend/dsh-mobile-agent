// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * AC1.1/AC1.2 的端到端验证：不是 mock —— 真的起 ServerSocket、真的用 Socket 连上去、真的走分帧。
 * ServerSocket/Socket 是纯 JVM API（非 android.jar stub），因此单测里行为与真机一致。
 */
class ShellDaemonServerTest {

  private fun withDaemon(maxConnections: Int = 8, block: (port: Int) -> Unit) {
    val server: ServerSocket = ShellDaemonMain.start(
      ShellDaemonMain.DaemonOptions(port = 0, proto = 1, maxConnections = maxConnections, debug = false),
    )
    try {
      block(server.localPort)
    } finally {
      server.close()
    }
  }

  @Test
  fun lengthPrefixedPingRoundTrip() = withDaemon { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      val request = """{"jsonrpc":"2.0","id":1,"method":"ping"}"""
      socket.getOutputStream().apply {
        write(FrameParser.frame(request.toByteArray(Charsets.UTF_8)))
        flush()
      }
      assertEquals(
        """{"jsonrpc":"2.0","id":1,"result":{"pong":true,"proto":1}}""",
        readFrame(socket),
      )
    }
  }

  @Test
  fun newlineDelimitedPingRoundTrip() = withDaemon { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      socket.getOutputStream().apply {
        write("{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"}\n".toByteArray(Charsets.UTF_8))
        flush()
      }
      val response = readLine(socket)
      assertTrue(response.contains("\"pong\":true"))
      assertTrue(response.contains("\"id\":3"))
    }
  }

  @Test
  fun twoFramesOnOneConnectionAreAnsweredIndependently() = withDaemon { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      val out = socket.getOutputStream()
      out.write(FrameParser.frame("""{"jsonrpc":"2.0","id":10,"method":"ping"}""".toByteArray()))
      out.write(FrameParser.frame("""{"jsonrpc":"2.0","id":11,"method":"nope"}""".toByteArray()))
      out.flush()
      // 复用同一个 FrameReader：每次新建 BufferedInputStream 会把第二个响应预读进旧流的缓冲里丢掉（不稳定）。
      val reader = FrameReader(socket)
      assertTrue(reader.read().contains("\"id\":10"))
      assertTrue(reader.read().contains("method_not_found"))
    }
  }

  @Test
  fun connectionLimitRefusesExtraSockets() = withDaemon(maxConnections = 1) { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { first ->
      first.soTimeout = 2000
      first.getOutputStream().flush()
      Thread.sleep(120)
      Socket(InetAddress.getByName("127.0.0.1"), port).use { extra ->
        extra.soTimeout = 2000
        val read = try {
          extra.getInputStream().read()
        } catch (error: java.io.IOException) {
          -1
        }
        assertEquals(-1, read)
      }
    }
  }

  /** 回归：一帧只能换回一个响应（历史 bug 会把同一帧反复回答，把连接洪泛）。 */
  @Test
  fun singleFrameGetsExactlyOneResponse() = withDaemon { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      socket.getOutputStream().apply {
        write(FrameParser.frame("""{"jsonrpc":"2.0","id":7,"method":"ping"}""".toByteArray()))
        flush()
      }
      assertTrue(readFrame(socket).contains("\"id\":7"))
      socket.soTimeout = 300
      val extra = try {
        socket.getInputStream().read()
      } catch (timeout: java.net.SocketTimeoutException) {
        -2
      }
      assertEquals("no second response expected", -2, extra)
    }
  }

  // ---- S1：带 token 的守护要求先握手 ----
  private fun withTokenDaemon(token: String, block: (port: Int) -> Unit) {
    val server: ServerSocket = ShellDaemonMain.start(
      ShellDaemonMain.DaemonOptions(port = 0, proto = 1, maxConnections = 8, debug = false, token = token),
    )
    try {
      block(server.localPort)
    } finally {
      server.close()
    }
  }

  /** 发一帧并读一帧（长度前缀）。 */
  private fun exchange(socket: Socket, request: String): String {
    socket.getOutputStream().apply {
      write(FrameParser.frame(request.toByteArray(Charsets.UTF_8)))
      flush()
    }
    return readFrame(socket)
  }

  /** 完整握手：hello → 验守护证明 → auth。失败抛 AssertionError。 */
  private fun performHandshake(socket: Socket, token: String, id: Int = 0) {
    val clientNonce = DaemonAuth.randomHex()
    val hello = MiniJson.stringify(
      jsonObj(
        "jsonrpc" to jsonStr("2.0"),
        "id" to jsonInt(id),
        "method" to jsonStr("hello"),
        "params" to jsonObj("nonce" to jsonStr(clientNonce)),
      ),
    )
    val helloResponse = MiniJson.parse(exchange(socket, hello)) as JsonValue.Obj
    val helloResult = helloResponse.obj("result")
      ?: throw AssertionError("expected hello result, got: " + MiniJson.stringify(helloResponse))
    val serverNonce = helloResult.string("nonce")!!
    assertEquals("hmac-sha256", helloResult.string("scheme"))
    val proof = helloResult.string("proof")!!
    if (!DaemonAuth.verify(token, DaemonAuth.serverProof(token, serverNonce, clientNonce), proof)) {
      throw AssertionError("daemon identity proof mismatch")
    }
    val auth = MiniJson.stringify(
      jsonObj(
        "jsonrpc" to jsonStr("2.0"),
        "id" to jsonInt(id),
        "method" to jsonStr("auth"),
        "params" to jsonObj("proof" to jsonStr(DaemonAuth.clientProof(token, clientNonce, serverNonce))),
      ),
    )
    val authResponse = MiniJson.parse(exchange(socket, auth)) as JsonValue.Obj
    val ok = authResponse.obj("result")?.bool("ok")
      ?: throw AssertionError("expected auth result, got: " + MiniJson.stringify(authResponse))
    if (!ok) throw AssertionError("auth rejected: " + MiniJson.stringify(authResponse))
  }

  @Test
  fun tokenDaemonCompletesHandshakeThenPing() = withTokenDaemon("ab".repeat(16)) { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      performHandshake(socket, "ab".repeat(16))
      val response = exchange(
        socket,
        "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}",
      )
      assertTrue(response, response.contains("\"pong\":true"))
      assertTrue(response, response.contains("\"id\":2"))
    }
  }

  @Test
  fun tokenDaemonRejectsPingBeforeHandshake() = withTokenDaemon("cd".repeat(16)) { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      val response = exchange(
        socket,
        "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"}",
      )
      assertTrue(response, response.contains("\"code\":-32005"))
      assertTrue(response, response.contains("auth_required"))
      assertTrue(response, response.contains("\"id\":3"))
    }
  }

  @Test
  fun tokenDaemonClosesConnectionOnWrongProof() = withTokenDaemon("ef".repeat(16)) { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      val clientNonce = DaemonAuth.randomHex()
      val hello = MiniJson.stringify(
        jsonObj(
          "jsonrpc" to jsonStr("2.0"),
          "id" to jsonInt(0),
          "method" to jsonStr("hello"),
          "params" to jsonObj("nonce" to jsonStr(clientNonce)),
        ),
      )
      val helloResponse = MiniJson.parse(exchange(socket, hello)) as JsonValue.Obj
      val serverNonce = helloResponse.obj("result")!!.string("nonce")!!
      val wrongProof = DaemonAuth.clientProof("00" + "ef".repeat(15), clientNonce, serverNonce)
      val auth = MiniJson.stringify(
        jsonObj(
          "jsonrpc" to jsonStr("2.0"),
          "id" to jsonInt(0),
          "method" to jsonStr("auth"),
          "params" to jsonObj("proof" to jsonStr(wrongProof)),
        ),
      )
      val authResponse = exchange(socket, auth)
      assertTrue(authResponse, authResponse.contains("\"code\":-32006"))
      assertTrue(authResponse, authResponse.contains("auth_failed"))
      // Reject：写回错误后必须关闭连接 —— 再读应得到 EOF（-1）。
      val input = socket.getInputStream()
      val extra = try {
        input.read()
      } catch (error: java.io.IOException) {
        -1
      }
      assertEquals("connection must be closed after auth_failed", -1, extra)
    }
  }

  @Test
  fun tokenDaemonStillAuthRequiredForMalformedFrames() = withTokenDaemon("12".repeat(16)) { port ->
    Socket(InetAddress.getByName("127.0.0.1"), port).use { socket ->
      socket.soTimeout = 5000
      val response = exchange(socket, "{not-json")
      assertTrue(response, response.contains("auth_required"))
    }
  }
  private fun readFrame(socket: Socket): String = FrameReader(socket).read()

  /** 同一连接上连续读多帧时复用它：流与解析器只建一次，避免预读字节被丢掉。 */
  private class FrameReader(socket: Socket) {
    private val input = BufferedInputStream(socket.getInputStream())
    private val parser = FrameParser()
    private val chunk = ByteArray(4096)

    fun read(): String {
      while (true) {
        // 先排空解析器里已缓冲的帧：一次 read 可能把两个响应读进同一个 parser，
        // 不先检查就会在第二次 read() 上无谓地阻塞到超时（曾导致本用例偶发失败）。
        parser.feed(ByteArray(0))?.let { return String(it, Charsets.UTF_8) }
        val read = input.read(chunk)
        require(read >= 0) { "connection closed before frame" }
        parser.feed(chunk.copyOfRange(0, read))?.let { return String(it, Charsets.UTF_8) }
      }
    }
  }

  private fun readLine(socket: Socket): String {
    val input = socket.getInputStream()
    val buffer = ByteArrayOutputStream()
    while (true) {
      val read = input.read()
      require(read >= 0) { "connection closed before newline" }
      if (read == 0x0A) return buffer.toString(Charsets.UTF_8.name())
      buffer.write(read)
    }
  }
}
