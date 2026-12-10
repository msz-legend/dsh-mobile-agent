// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.io.BufferedInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.system.exitProcess

/**
 * 守护进程入口。预期由 PC 网关经 ADB 无线调试拉起（A2）：
 *
 * ```
 * adb shell "CLASSPATH=/data/local/tmp/shell-daemon.jar app_process /system/bin \
 *   com.dsh.mobilebridge.shelldaemon.ShellDaemonMain --port 43110 --token <hex>"
 * adb forward tcp:43110 tcp:43110
 * ```
 *
 * 只监听 127.0.0.1（A3：由手机 App 在设备内转发，不对局域网暴露）。
 *
 * 分帧自动识别：连接首字节是 '{'（0x7B）→ 换行分隔的 UTF-8 JSON（便于 nc/curl 手工联调）；
 * 否则按 4 字节大端长度前缀分帧（生产路径，二进制安全）。
 *
 * 鉴权（S1，fail-closed）：CLI main() 无 --token 且未显式 --allow-anonymous 时拒绝启动；
 * 带 token 的守护要求每条连接先完成 HMAC-SHA256 握手（见 [DaemonAuth] / [AuthGate]），
 * 任意 RPC 都不会在握手前到达 [RpcHandler]。库入口 [start] 的默认参数保持匿名
 * （供 JVM 单测 / 嵌入复用），fail-closed 只做在 CLI main()。
 */
object ShellDaemonMain {
  const val DEFAULT_PORT = 43110
  private val connectionSeq = AtomicInteger(0)

  @JvmStatic
  fun main(args: Array<String>) {
    val options = try {
      parseArgs(args)
    } catch (error: IllegalArgumentException) {
      System.err.println("shell-daemon: invalid arguments: " + (error.message ?: error.javaClass.simpleName))
      exitProcess(2)
    }
    if (options.help) {
      println(
        "usage: ShellDaemonMain [--port N] [--proto N] [--max-connections N] [--token <hex>]" +
          " [--allow-anonymous] [--log-requests] [--idle-timeout-ms N] [--debug] [--help]",
      )
      return
    }
    if (options.token == null && !options.allowAnonymous) {
      // S1 fail-closed：无鉴权时 43110 上任何本地 App 都能直接 tap/screenshot，宁可拒绝启动。
      System.err.println(
        "shell-daemon: refusing to start without authentication: " +
          "pass --token <32-128 hex chars> (recommended) or --allow-anonymous " +
          "to accept unauthenticated local connections",
      )
      exitProcess(2)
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
   * [ShadowDaemonApp.handler] 注入五件套方法。默认 DaemonOptions 是匿名的（S1：
   * fail-closed 只做在 CLI main()），传 token 时每条连接先过 [AuthGate] 握手。
   */
  fun start(
    options: DaemonOptions = DaemonOptions(),
    handler: RpcHandler = RpcHandler(options.proto),
  ): ServerSocket {
    val server = ServerSocket(options.port, BACKLOG, InetAddress.getByName("127.0.0.1"))
    val authMode = if (options.token != null) "token" else "anonymous"
    log(
      options,
      "shell-daemon listening on 127.0.0.1:" + server.localPort +
        " proto=" + options.proto + " auth=" + authMode,
    )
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
          } catch (error: ProtocolException) {
            // S6：协议层错误（帧超限/超长行）单独分类。
            log(options, "protocol error: " + (error.message ?: error.javaClass.simpleName))
          } catch (error: SocketTimeoutException) {
            // S6/S3：读空闲超时（含握手期间不发数据的连接）。
            log(options, "idle timeout")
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
    // S3：accept 后、读首字节前设空闲超时；0 = 关闭。超时表现为 SocketTimeoutException（S6 分类日志）。
    if (options.idleTimeoutMs > 0) {
      client.soTimeout = options.idleTimeoutMs
    }
    val input = BufferedInputStream(client.getInputStream())
    val output = client.getOutputStream()

    val first = readFirstByte(input) ?: return
    val lineMode = first.toInt() == 0x7B // '{'

    // S1：token 非空时每条连接先过 AuthGate，OPEN 后帧才交给 handler；匿名（null）直接 RPC。
    val gate = options.token?.let { AuthGate(it, handler.supportedProto) }

    if (lineMode) {
      serveLines(input, first, output, handler, options, gate)
    } else {
      serveFrames(input, first, output, handler, options, gate)
    }
  }

  private fun serveLines(
    input: BufferedInputStream,
    first: Byte,
    output: java.io.OutputStream,
    handler: RpcHandler,
    options: DaemonOptions,
    gate: AuthGate?,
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
          when (val decision = route(line, gate, handler, options)) {
            is Route.Close -> {
              writeLine(output, decision.json)
              return
            }

            is Route.Reply -> writeLine(output, decision.json)
          }
        } else {
          pending.append(char)
          // S2：单行长度无上限时，对方"只发数据不发换行"即可打爆内存；与帧上限共用同一护栏。
          if (pending.length > options.maxFrameBytes) {
            throw ProtocolException("line exceeds max " + options.maxFrameBytes + " chars")
          }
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
    gate: AuthGate?,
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
      // FrameParser.feed 抛出的 ProtocolException 有意向外传播（S6 统一分类日志并关连接）。
      var frame: ByteArray? = parser.feed(incoming)
      while (frame != null) {
        when (val decision = route(String(frame, Charsets.UTF_8), gate, handler, options)) {
          is Route.Close -> {
            writeFramed(output, decision.json)
            return
          }

          is Route.Reply -> writeFramed(output, decision.json)
        }
        frame = parser.feed(ByteArray(0))
      }
    }
  }

  /** 连接层单帧路由（S1）：先过 [AuthGate]，OPEN 后交给 [dispatch]（S9 审计）。 */
  private fun route(raw: String, gate: AuthGate?, handler: RpcHandler, options: DaemonOptions): Route {
    if (gate == null) return Route.Reply(dispatch(handler, raw, options))
    return when (val decision = gate.onFrame(raw)) {
      is AuthGate.Decision.Respond -> Route.Reply(decision.json)
      is AuthGate.Decision.Reject -> Route.Close(decision.json)
      AuthGate.Decision.Pass -> Route.Reply(dispatch(handler, raw, options))
    }
  }

  /** 交给 handler 处理；logRequests 时打一条不含 params 的审计行（S9，隐私：只记方法名与结果）。 */
  private fun dispatch(handler: RpcHandler, raw: String, options: DaemonOptions): String {
    if (!options.logRequests) return handler.handle(raw)
    val method = try {
      (MiniJson.parse(raw) as? JsonValue.Obj)?.string("method") ?: "?"
    } catch (error: Exception) {
      "?"
    }
    val response = handler.handle(raw)
    println("shell-daemon: rpc " + method + " -> " + outcomeOf(response))
    return response
  }

  private fun outcomeOf(response: String): String {
    if (response.isEmpty()) return "notification"
    val parsed = try {
      MiniJson.parse(response) as? JsonValue.Obj
    } catch (error: Exception) {
      null
    } ?: return "?"
    val error = parsed.obj("error")
    if (error != null) return error.string("message") ?: "error"
    return if (parsed["result"] != null) "ok" else "?"
  }

  private fun writeLine(output: java.io.OutputStream, json: String) {
    if (json.isEmpty()) return
    output.write(json.toByteArray(Charsets.UTF_8))
    output.write('\n'.code)
    output.flush()
  }

  private fun writeFramed(output: java.io.OutputStream, json: String) {
    if (json.isEmpty()) return
    output.write(FrameParser.frame(json.toByteArray(Charsets.UTF_8)))
    output.flush()
  }

  private fun readFirstByte(input: BufferedInputStream): Byte? {
    val probe = ByteArray(1)
    val read = input.read(probe)
    return if (read <= 0) null else probe[0]
  }

  /** 连接层一帧的处理结果：Reply 写回（可为空 = 通知）；Close 写回后立即关连接（鉴权失败）。 */
  private sealed class Route {
    class Reply(val json: String) : Route()
    class Close(val json: String) : Route()
  }

  data class DaemonOptions(
    val port: Int = DEFAULT_PORT,
    val proto: Int = RpcHandler.PROTO_VERSION,
    val maxConnections: Int = 8,
    val maxFrameBytes: Int = FrameParser.DEFAULT_MAX_FRAME_BYTES,
    /** S1：握手 token（32-128 hex）；null = 匿名（仅当 allowAnonymous，见 main() 的 fail-closed）。 */
    val token: String? = null,
    val allowAnonymous: Boolean = false,
    val logRequests: Boolean = false,
    /** S3：读空闲超时毫秒；0 = 关闭。默认 30000。 */
    val idleTimeoutMs: Int = 30_000,
    val debug: Boolean = false,
    val help: Boolean = false,
  )

  fun parseArgs(args: Array<String>): DaemonOptions {
    var options = DaemonOptions()
    var index = 0

    /** S10：严格取值——缺失或非法直接抛 IllegalArgumentException，绝不静默回落默认值。 */
    fun requireIntValue(flag: String): Int {
      index += 1
      val raw = args.getOrNull(index)
        ?: throw IllegalArgumentException("missing value for " + flag)
      return raw.toIntOrNull()
        ?: throw IllegalArgumentException("invalid value for " + flag + ": " + raw)
    }

    while (index < args.size) {
      when (args[index]) {
        "--port" -> {
          val value = requireIntValue("--port")
          if (value !in 0..65535) throw IllegalArgumentException("port out of range: " + value)
          options = options.copy(port = value)
        }

        "--proto" -> {
          val value = requireIntValue("--proto")
          if (value < 1) throw IllegalArgumentException("proto must be >= 1: " + value)
          options = options.copy(proto = value)
        }

        "--max-connections" -> {
          val value = requireIntValue("--max-connections")
          if (value < 1) throw IllegalArgumentException("max-connections must be >= 1: " + value)
          options = options.copy(maxConnections = value)
        }

        "--idle-timeout-ms" -> {
          val value = requireIntValue("--idle-timeout-ms")
          if (value < 0) throw IllegalArgumentException("idle-timeout-ms must be >= 0: " + value)
          options = options.copy(idleTimeoutMs = value)
        }

        "--token" -> {
          index += 1
          val value = args.getOrNull(index)
            ?: throw IllegalArgumentException("missing value for --token")
          if (!DaemonAuth.isValidToken(value)) {
            // 不回显 token 内容，只给长度，避免把值写进日志。
            throw IllegalArgumentException("--token must be 32-128 hex chars, got " + value.length + " chars")
          }
          options = options.copy(token = value)
        }

        "--allow-anonymous" -> options = options.copy(allowAnonymous = true)
        "--log-requests" -> options = options.copy(logRequests = true)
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
