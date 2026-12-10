// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.Context
import android.util.Log
import com.dsh.mobilebridge.shelldaemon.ShellDaemonClient
import com.dsh.mobilebridge.shelldaemon.ShellDaemonException
import io.github.muntashirakon.adb.AbsAdbConnectionManager
import io.github.muntashirakon.adb.AdbAuthenticationFailedException
import io.github.muntashirakon.adb.AdbPairingRequiredException
import java.io.IOException
import java.security.PrivateKey
import java.security.cert.Certificate
import java.util.concurrent.TimeUnit

/**
 * [WirelessAdbTransport] 的真实实现：用 libadb-android 直接当 ADB 客户端。
 *
 * 流程对应系统「无线调试」对话框：
 * 1. pair：SPAKE2 + TLS 握手，把我们的证书公钥登记进手机 adbd；
 * 2. connect：走 mDNS (_adb-tls-connect._tcp) 找到 adbd 的 TLS 端口并用已登记密钥认证；
 * 3. launchDaemon：开一个 shell 服务流，执行 `app_process ... &` 拉起守护；
 * 4. probeDaemon：用 [ShellDaemonClient] 从 App 进程直连 127.0.0.1:port 做一次带 token 的 ping。
 *
 * 所有方法都必须在后台线程调用（libadb 的 connect/pair 是阻塞的）。
 */
class LibAdbTransport(
    context: Context,
    private val identity: AdbIdentityStore.Identity,
    private val connectTimeoutMs: Long = 8_000,
) : WirelessAdbTransport {
    private val appContext = context.applicationContext
    private var manager: AdbManager? = null

    private inner class AdbManager : AbsAdbConnectionManager() {
        override fun getPrivateKey(): PrivateKey = identity.privateKey

        override fun getCertificate(): Certificate = identity.certificate

        override fun getDeviceName(): String = identity.deviceName
    }

    private fun manager(): AdbManager {
        val existing = manager
        if (existing != null) return existing
        return AdbManager().also {
            it.setHostAddress("127.0.0.1")
            it.setTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
            manager = it
        }
    }

    override fun pair(endpoint: PairingEndpoint, pairingCode: String): String? = try {
        manager().setHostAddress(endpoint.host)
        if (manager().pair(endpoint.port, pairingCode)) null else "配对未完成（对方未确认）"
    } catch (e: Exception) {
        Log.w(TAG, "pair failed", e)
        "配对失败：" + (e.message ?: e.javaClass.simpleName)
    }

    override fun connect(): String? = try {
        manager().connectTls(appContext, connectTimeoutMs)
        if (manager().isConnected) null else "ADB 连接未建立（认证未通过）"
    } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        "查找无线调试端口超时（mDNS 未广播）"
    } catch (e: AdbPairingRequiredException) {
        "ADB 要求重新配对：请确认配对码与端口是否来自当前无线调试会话"
    } catch (e: AdbAuthenticationFailedException) {
        "ADB 拒绝了本机证书（配对关系失效，请重新配对）"
    } catch (e: IOException) {
        Log.w(TAG, "connect failed", e)
        "连接无线调试失败：" + (e.message ?: e.javaClass.simpleName)
    }

    override fun launchDaemon(command: String): String? = try {
        val stream = manager().openStream("shell:" + command)
        // 命令以 & 结尾，shell 会立即返回；读一小段把可能残留的输出排空，再关流。
        try {
            val buffer = ByteArray(4096)
            runCatching { stream.read(buffer, 0, buffer.size) }
            runCatching { stream.close() }
        } catch (e: IOException) {
            Log.w(TAG, "launch read failed", e)
        }
        null
    } catch (e: Exception) {
        Log.w(TAG, "launch failed", e)
        "shell 执行失败：" + (e.message ?: e.javaClass.simpleName)
    }

    override fun probeDaemon(port: Int, token: String?): Boolean = try {
        ShellDaemonClient(port = port, token = token).use { it.handshake() }
        true
    } catch (e: ShellDaemonException) {
        false
    } catch (e: Exception) {
        false
    }

    override fun close() {
        runCatching { manager?.close() }
        manager = null
    }

    companion object {
        private const val TAG = "LibAdbTransport"
    }
}
