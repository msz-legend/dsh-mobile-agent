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
      assertTrue(readFrame(socket).contains("\"id\":10"))
      assertTrue(readFrame(socket).contains("method_not_found"))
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
  private fun readFrame(socket: Socket): String {
    val input = BufferedInputStream(socket.getInputStream())
    val parser = FrameParser()
    val chunk = ByteArray(4096)
    while (true) {
      val read = input.read(chunk)
      require(read >= 0) { "connection closed before frame" }
      val frame = parser.feed(chunk.copyOfRange(0, read))
      if (frame != null) return String(frame, Charsets.UTF_8)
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
