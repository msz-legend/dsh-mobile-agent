// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.io.BufferedInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.atomic.AtomicInteger

/**
 * 守护进程入口。预期由 PC 网关经 ADB 无线调试拉起（A2）：
 *
 * ```
 * adb shell "CLASSPATH=/data/local/tmp/shell-daemon.jar app_process /system/bin \
 *   com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110"
 * adb forward tcp:43110 tcp:43110
 * ```
 *
 * 只监听 127.0.0.1（A3：由手机 App 在设备内转发，不对局域网暴露）。
 *
 * 分帧自动识别：连接首字节是 '{'（0x7B）→ 换行分隔的 UTF-8 JSON（便于 nc/curl 手工联调）；
 * 否则按 4 字节大端长度前缀分帧（生产路径，二进制安全）。
 */
object ShellDaemonMain {
  const val DEFAULT_PORT = 43110
  private val connectionSeq = AtomicInteger(0)

  @JvmStatic
  fun main(args: Array<String>) {
    val options = parseArgs(args)
    if (options.help) {
      println("usage: ShellDaemonMain [--port N] [--proto N] [--max-connections N] [--debug] [--help]")
      return
    }
    // 真机装配失败（反射拿不到系统 Context 等）不直接退出：降级成只有 ping 的骨架，
    // 让网关至少能建立链路并看到明确的 stderr 提示，而不是连接被拒后无从排障。
    val runtime =
      try {
        DaemonWiring.build { message -> log(options, message) }
      } catch (error: Throwable) {
        System.err.println(
          "shell-daemon: wiring failed (" + (error.message ?: error.javaClass.simpleName) +
            "), falling back to ping-only",
        )
        null
      }

    val server = start(options, runtime?.handler ?: RpcHandler(options.proto))
    Runtime.getRuntime().addShutdownHook(
      Thread {
        try {
          runtime?.shutdown()
        } catch (ignored: Throwable) {
        }
        try {
          server.close()
        } catch (ignored: Throwable) {
        }
      },
    )
    // app_process 的 main 返回后进程就退出；accept 线程虽非 daemon，这里显式挂住更直观。
    java.util.concurrent.CountDownLatch(1).await()
  }

  /**
   * 供测试/嵌入复用；返回已绑定的 ServerSocket。
   *
   * [handler] 为空时只提供 ping（刀1 骨架行为）；app_process 真实运行时应由
   * [ShadowDaemonApp.handler] 注入五件套方法。
   */
  fun start(
    options: DaemonOptions = DaemonOptions(),
    handler: RpcHandler = RpcHandler(options.proto),
  ): ServerSocket {
    val server = ServerSocket(options.port, BACKLOG, InetAddress.getByName("127.0.0.1"))
    log(options, "shell-daemon listening on 127.0.0.1:" + server.localPort + " proto=" + options.proto)
    Thread({
      while (!server.isClosed) {
        val client = try {
          server.accept()
        } catch (error: IOException) {
          if (server.isClosed) break
          log(options, "accept failed: " + (error.message ?: error.javaClass.simpleName))
          continue
        }
        if (connectionSeq.get() >= options.maxConnections) {
          log(options, "connection refused: limit " + options.maxConnections)
          try {
            client.close()
          } catch (ignored: IOException) {
          }
          continue
        }
        connectionSeq.incrementAndGet()
        Thread({
          try {
            serve(client, handler, options)
          } catch (error: Exception) {
            log(options, "connection error: " + (error.message ?: error.javaClass.simpleName))
          } finally {
            connectionSeq.decrementAndGet()
            try {
              client.close()
            } catch (ignored: IOException) {
            }
          }
        }, "shell-daemon-conn").apply { isDaemon = true }.start()
      }
    }, "shell-daemon-accept").apply { isDaemon = false }.start()
    return server
  }

  private fun serve(client: Socket, handler: RpcHandler, options: DaemonOptions) {
    client.tcpNoDelay = true
    val input = BufferedInputStream(client.getInputStream())
    val output = client.getOutputStream()

    val first = readFirstByte(input) ?: return
    val lineMode = first.toInt() == 0x7B // '{'

    if (lineMode) {
      serveLines(input, first, output, handler, options)
    } else {
      serveFrames(input, first, output, handler, options)
    }
  }

  private fun serveLines(
    input: BufferedInputStream,
    first: Byte,
    output: java.io.OutputStream,
    handler: RpcHandler,
    options: DaemonOptions,
  ) {
    var pending = StringBuilder()
    pending.append(first.toInt().toChar())
    val chunk = ByteArray(4096)
    while (true) {
      val read = input.read(chunk)
      if (read < 0) return
      for (index in 0 until read) {
        val char = chunk[index].toInt().toChar()
        if (char == '\n') {
          val line = pending.toString().trim()
          pending = StringBuilder()
          if (line.isEmpty()) continue
          val response = handler.handle(line)
          if (response.isNotEmpty()) {
            output.write(response.toByteArray(Charsets.UTF_8))
            output.write('\n'.code)
            output.flush()
          }
        } else {
          pending.append(char)
        }
      }
    }
  }

  private fun serveFrames(
    input: BufferedInputStream,
    first: Byte,
    output: java.io.OutputStream,
    handler: RpcHandler,
    options: DaemonOptions,
  ) {
    val parser = FrameParser(options.maxFrameBytes)
    val chunk = ByteArray(4096)
    // 首字节属于长度头的一部分，不能丢：先喂进去，凑成第一帧后再走常规读循环。
    var next: ByteArray? = byteArrayOf(first)
    while (true) {
      val incoming = next ?: run {
        val read = input.read(chunk)
        if (read < 0) return
        chunk.copyOfRange(0, read)
      }
      next = null
      // 一次读到的字节可能含多帧：喂一次后把 parser 里积压的帧全部排空再回去读。
      // （历史 bug：把同一块字节反复 feed，会让每帧被回答无限次，连接被自己洪泛。见 ShellDaemonServerTest.noDuplicateResponses）
      var frame: ByteArray? = parser.feed(incoming)
      while (frame != null) {
        val response = handler.handle(String(frame, Charsets.UTF_8))
        if (response.isNotEmpty()) {
          output.write(FrameParser.frame(response.toByteArray(Charsets.UTF_8)))
          output.flush()
        }
        frame = parser.feed(ByteArray(0))
      }
    }
  }

  private fun readFirstByte(input: BufferedInputStream): Byte? {
    val probe = ByteArray(1)
    val read = input.read(probe)
    return if (read <= 0) null else probe[0]
  }

  data class DaemonOptions(
    val port: Int = DEFAULT_PORT,
    val proto: Int = RpcHandler.PROTO_VERSION,
    val maxConnections: Int = 8,
    val maxFrameBytes: Int = FrameParser.DEFAULT_MAX_FRAME_BYTES,
    val debug: Boolean = false,
    val help: Boolean = false,
  )

  fun parseArgs(args: Array<String>): DaemonOptions {
    var options = DaemonOptions()
    var index = 0
    while (index < args.size) {
      when (args[index]) {
        "--port" -> {
          index += 1
          val value = args.getOrNull(index)?.toIntOrNull()
          if (value != null) options = options.copy(port = value)
        }

        "--proto" -> {
          index += 1
          val value = args.getOrNull(index)?.toIntOrNull()
          if (value != null) options = options.copy(proto = value)
        }

        "--max-connections" -> {
          index += 1
          val value = args.getOrNull(index)?.toIntOrNull()
          if (value != null && value > 0) options = options.copy(maxConnections = value)
        }

        "--debug" -> options = options.copy(debug = true)
        "--help", "-h" -> options = options.copy(help = true)
      }
      index += 1
    }
    return options
  }

  private fun log(options: DaemonOptions, message: String) {
    if (!options.debug) return
    println("shell-daemon: " + message)
  }

  private const val BACKLOG = 16
}
