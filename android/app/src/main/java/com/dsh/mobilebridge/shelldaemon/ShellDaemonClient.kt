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
    /** S1：握手 token（32-128 hex）；非空时每条新连接在首次 call() 前先完成 HMAC 握手。 */
    private val token: String? = null,
) : java.io.Closeable {
    private val lock = ReentrantLock()
    private var socket: Socket? = null
    private var input: DataInputStream? = null
    private var output: DataOutputStream? = null
    private var nextId = 0

    /** S1：当前连接是否已通过握手；reset() 会清掉，让下一次调用重新握手。 */
    private var authed = false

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
            val ct0 = System.currentTimeMillis()
            fresh.connect(InetSocketAddress(host, port), connectTimeoutMs)
            android.util.Log.i("ShellDaemonClient", "connect " + host + ":" + port + " +" + (System.currentTimeMillis() - ct0) + "ms")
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
        if (token != null && !authed) {
            val at0 = System.currentTimeMillis()
            performAuthHandshake(freshInput, freshOutput)
            android.util.Log.i("ShellDaemonClient", "authHandshake done +" + (System.currentTimeMillis() - at0) + "ms")
        }
        return freshInput to freshOutput
    }

    /**
     * S1：带 token 的连接在首次 call() 前完成的握手（帧格式与守护一致：4 字节大端长度前缀）。
     * 两步都要验：先用 serverProof 确认对端真的持有 token（防本机冒名监听 43110），
     * 再交出 clientProof。任何失败都 reset()，让下一次调用重连。
     */
    private fun performAuthHandshake(inp: DataInputStream, out: DataOutputStream) {
        // 局部 val 让 token 在本函数内是非空类型（属性是 String?）。
        val token = this.token ?: failUnreachable("auth handshake requires a token")
        val clientNonce = DaemonAuth.randomHex()
        val hello = MiniJson.stringify(
            jsonObj(
                "jsonrpc" to jsonStr("2.0"),
                "id" to jsonInt(0),
                "method" to jsonStr("hello"),
                "params" to jsonObj("nonce" to jsonStr(clientNonce)),
            ),
        )
        val helloResponse = parseFrame(exchangeFrame(inp, out, hello), "hello")
        helloResponse.obj("error")?.let { throw authHandshakeError(it) }
        val helloResult = helloResponse.obj("result") ?: failUnreachable("hello response missing result")
        val serverNonce = helloResult.string("nonce") ?: failUnreachable("hello response missing nonce")
        val proof = helloResult.string("proof") ?: failUnreachable("hello response missing proof")
        if (!DaemonAuth.verify(token, DaemonAuth.serverProof(token, serverNonce, clientNonce), proof)) {
            reset()
            throw ShellDaemonException(
                RpcErrors.AUTH_FAILED,
                "auth_failed",
                "daemon identity proof mismatch",
            )
        }
        val auth = MiniJson.stringify(
            jsonObj(
                "jsonrpc" to jsonStr("2.0"),
                "id" to jsonInt(0),
                "method" to jsonStr("auth"),
                "params" to jsonObj(
                    "proof" to jsonStr(DaemonAuth.clientProof(token, clientNonce, serverNonce)),
                ),
            ),
        )
        val authResponse = parseFrame(exchangeFrame(inp, out, auth), "auth")
        authResponse.obj("error")?.let { throw authHandshakeError(it) }
        val authResult = authResponse.obj("result") ?: failUnreachable("auth response missing result")
        if (authResult.bool("ok") != true) failUnreachable("auth response missing ok:true")
        authed = true
    }

    /** 写一帧、读一帧；链路失败转 CODE_UNREACHABLE（连接已在 reset() 里关闭）。 */
    private fun exchangeFrame(inp: DataInputStream, out: DataOutputStream, request: String): String {
        return try {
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
            String(bytes, Charsets.UTF_8)
        } catch (error: IOException) {
            reset()
            throw ShellDaemonException(
                ShellDaemonException.CODE_UNREACHABLE,
                "daemon_unavailable",
                "auth handshake failed: " + (error.message ?: error.javaClass.simpleName),
                error,
            )
        }
    }

    private fun parseFrame(raw: String, step: String): JsonValue.Obj {
        val parsed = try {
            MiniJson.parse(raw) as? JsonValue.Obj
        } catch (error: Exception) {
            null
        }
        return parsed ?: failUnreachable("malformed " + step + " response")
    }

    private fun failUnreachable(message: String): Nothing {
        reset()
        throw ShellDaemonException(
            ShellDaemonException.CODE_UNREACHABLE,
            "daemon_unavailable",
            "auth handshake failed: " + message,
        )
    }

    /** 守护在握手阶段返回了结构化错误：透出其 code/name，连接作废。 */
    private fun authHandshakeError(error: JsonValue.Obj): Nothing {
        val code = error.int("code") ?: RpcErrors.AUTH_FAILED
        val name = error.string("message") ?: "auth_failed"
        reset()
        throw ShellDaemonException(code, name, name)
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
        authed = false
    }
}
