// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** 守护返回的 JSON-RPC 错误，或链路级失败（[CODE_UNREACHABLE]）。 */
class ShellDaemonException(
    val code: Int,
    val name: String,
    message: String,
    cause: Throwable? = null,
) : Exception(message, cause) {
    companion object {
        /** 非 JSON-RPC 错误码：连不上/写失败/超时，客户端应当重连。 */
        const val CODE_UNREACHABLE = -1
    }
}

/**
 * 守护进程的 JSON-RPC 客户端（长度前缀帧，与 [ShellDaemonMain] 的服务端一致）。
 *
 * 设计取舍：
 * - 同步调用：手机侧的指令执行本来就在 Dispatchers.IO 里串行等待结果，异步反而要多一层状态机；
 * - 单连接 + 互斥锁：一台手机只有一条守护链路，多线程并发调用会被串行化（守护本身也是单线程处理）；
 * - 出错即断开：任何 IOException 都 reset()，让下一次调用重连，避免半死连接一直报错。
 *
 * 纯 JVM 实现（只用 java.net + MiniJson），可在单测里对真 ServerSocket 跑。
 */
class ShellDaemonClient(
    private val host: String = "127.0.0.1",
    private val port: Int = ShellDaemonMain.DEFAULT_PORT,
    private val connectTimeoutMs: Int = 1_000,
    private val readTimeoutMs: Int = 10_000,
    private val maxFrameBytes: Int = FrameParser.DEFAULT_MAX_FRAME_BYTES,
    private val socketFactory: () -> Socket = { Socket() },
) : java.io.Closeable {
    private val lock = ReentrantLock()
    private var socket: Socket? = null
    private var input: DataInputStream? = null
    private var output: DataOutputStream? = null
    private var nextId = 0

    fun isConnected(): Boolean = lock.withLock { socket?.isConnected == true && socket?.isClosed == false }

    /**
     * 发起一次调用，返回 result 的 JSON 文本（不含外层信封）。
     *
     * @param paramsJson 已序列化的 params 对象文本；null 表示不带 params。
     */
    fun call(
        method: String,
        paramsJson: String? = null,
    ): String = lock.withLock {
        val (inp, out) = ensureConnected()
        nextId += 1
        val request =
            StringBuilder()
                .append("{\"jsonrpc\":\"2.0\",\"id\":").append(nextId)
                .append(",\"method\":").append(MiniJson.stringify(jsonStr(method)))
                .apply { if (paramsJson != null) append(",\"params\":").append(paramsJson) }
                .append('}')
                .toString()

        try {
            val payload = request.toByteArray(Charsets.UTF_8)
            out.writeInt(payload.size)
            out.write(payload)
            out.flush()

            val length = inp.readInt()
            if (length <= 0 || length > maxFrameBytes) {
                throw IOException("invalid response frame length: " + length)
            }
            val bytes = ByteArray(length)
            inp.readFully(bytes)
            parseResponse(String(bytes, Charsets.UTF_8))
        } catch (error: IOException) {
            reset()
            throw ShellDaemonException(
                ShellDaemonException.CODE_UNREACHABLE,
                "daemon_unavailable",
                "shell daemon unreachable: " + (error.message ?: error.javaClass.simpleName),
                error,
            )
        }
    }

    /** 握手：ping 一次并返回守护的协议版本，用于确认对端确实是我们的守护。 */
    fun handshake(): Int {
        val result = MiniJson.parse(call("ping"))
        val proto = (result as? JsonValue.Obj)?.int("proto")
        if (proto == null) {
            reset()
            throw ShellDaemonException(ShellDaemonException.CODE_UNREACHABLE, "daemon_unavailable", "unexpected ping response")
        }
        return proto
    }

    override fun close() {
        lock.withLock { reset() }
    }

    private fun ensureConnected(): Pair<DataInputStream, DataOutputStream> {
        val existing = socket
        if (existing != null && existing.isConnected && !existing.isClosed) {
            return input!! to output!!
        }
        reset()
        val fresh = socketFactory()
        try {
            fresh.tcpNoDelay = true
            fresh.connect(InetSocketAddress(host, port), connectTimeoutMs)
            fresh.soTimeout = readTimeoutMs
        } catch (error: IOException) {
            try {
                fresh.close()
            } catch (ignored: IOException) {
            }
            throw ShellDaemonException(
                ShellDaemonException.CODE_UNREACHABLE,
                "daemon_unavailable",
                "cannot connect to " + host + ":" + port + " (" + (error.message ?: error.javaClass.simpleName) + ")",
                error,
            )
        }
        val freshInput = DataInputStream(fresh.getInputStream().buffered())
        val freshOutput = DataOutputStream(fresh.getOutputStream().buffered())
        socket = fresh
        input = freshInput
        output = freshOutput
        return freshInput to freshOutput
    }

    private fun parseResponse(raw: String): String {
        val parsed = try {
            MiniJson.parse(raw)
        } catch (error: Exception) {
            throw ShellDaemonException(RpcErrors.PARSE_ERROR, "parse_error", "malformed response: " + error.message)
        }
        val envelope = parsed as? JsonValue.Obj
            ?: throw ShellDaemonException(RpcErrors.INVALID_REQUEST, "invalid_request", "response is not an object")

        val error = envelope.obj("error")
        if (error != null) {
            val code = error.int("code") ?: RpcErrors.INTERNAL_ERROR
            val name = error.string("message") ?: "internal_error"
            val detail = error.obj("data")?.let { MiniJson.stringify(it) }
            throw ShellDaemonException(code, name, if (detail == null) name else name + ": " + detail)
        }
        return MiniJson.stringify(envelope["result"] ?: JsonValue.Null)
    }

    private fun reset() {
        try {
            socket?.close()
        } catch (ignored: IOException) {
        }
        socket = null
        input = null
        output = null
    }
}
