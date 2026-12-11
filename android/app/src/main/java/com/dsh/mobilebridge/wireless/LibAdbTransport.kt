// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.Context
import android.util.Log
import com.dsh.mobilebridge.a11y.ShellExecResult
import com.dsh.mobilebridge.shelldaemon.ShellDaemonClient
import com.dsh.mobilebridge.shelldaemon.ShellDaemonException
import io.github.muntashirakon.adb.AbsAdbConnectionManager
import io.github.muntashirakon.adb.AdbAuthenticationFailedException
import io.github.muntashirakon.adb.AdbPairingRequiredException
import java.io.IOException
import java.security.PrivateKey
import java.security.cert.Certificate
import java.util.concurrent.CountDownLatch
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
    private val legacyTimeoutMs: Long = 60_000,
    // 15s 等全量排空在「App 自启」场景致命：BroadcastReceiver.goAsync 宽限期 ~10s，
    // 超时后进程被 cached + cgroup freezer 冻结（ColorOS 实测 oom adj 706 / procState CEM），
    // probe 与 token 落盘全部胎死腹中。daemon 用 setsid 脱离，流是否 EOF 不影响其存活，
    // 这里只等 2.5s 就强制关流进入探活（与 HONOR 实测排空路径一致）。
    private val launchTimeoutMs: Long = 2_500,
) : WirelessAdbTransport {
    private val appContext = context.applicationContext
    private var manager: AdbManager? = null

    private inner class AdbManager : AbsAdbConnectionManager() {
        override fun getPrivateKey(): PrivateKey = identity.privateKey

        // 明文 TCP 只消费 certificate.getPublicKey()；BC 不可用的平台（EMUI 10）降级为公钥占位，
        // 强走 TLS 会在 getEncoded()/X509 强转处得到明确异常。
        override fun getCertificate(): Certificate =
            identity.certificate ?: PublicKeyOnlyCertificate(identity.publicKey)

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

    /**
     * 明文 TCP 连接。未知密钥时 adbd 会让系统弹「允许 USB 调试吗？」授权框，
     * 这里把超时放宽到 [legacyTimeoutMs] 等用户点允许；勾选"始终允许"后 key 落进 adb_keys，之后连接是静默的。
     */
    override fun connectLegacy(host: String, port: Int): String? = try {
        val m = manager()
        m.setTimeout(legacyTimeoutMs, TimeUnit.MILLISECONDS)
        m.connect(host, port)
        if (m.isConnected) null else "ADB 连接未建立（授权被拒绝或超时）"
    } catch (e: InterruptedException) {
        Thread.currentThread().interrupt()
        "等待授权超时：请在手机上点「允许 USB 调试」后重试"
    } catch (e: AdbPairingRequiredException) {
        "该设备要求 TLS 配对，请改用无线调试模式"
    } catch (e: AdbAuthenticationFailedException) {
        "ADB 拒绝了本机密钥：请在授权弹窗勾选\"始终允许\"，或在开发者选项里\"撤销 USB 调试授权\"后重试"
    } catch (e: IOException) {
        Log.w(TAG, "connectLegacy failed", e)
        "连接 adb tcp 失败：" + (e.message ?: e.javaClass.simpleName) + "（PC 先执行 adb tcpip " + port + "）"
    }

    /**
     * 执行一条短命令并取回 stdout（A11yKeeper 借 shell uid 写 Settings.Secure 的通道）。
     *
     * 与 [launchDaemon] 语义相反：这里命令必须跑完（读到 EOF），输出就是结果；
     * raw v2 shell 流不透出命令退出码，所以 exitCode 只有两级——0=流正常读完，
     * -1=未连接 / 重连失败 / 超时 / 流异常（错误原因放 stdout）。正因退出码不可信，
     * 调用方（ShellSecureSettingsAccess）必须回读校验，本方法只保证「不抛」。
     * 未连接时先自动 [connect] 一次；openStream 抛错再重连重试一次，仍失败才放弃。
     * 串行执行：同一个 manager 不并发开两条 shell 流。
     */
    @Synchronized
    fun runShell(command: String, timeoutMs: Long = 8_000): ShellExecResult {
        val m = manager()
        if (!m.isConnected) {
            connect()?.let { return ShellExecResult(-1, it) }
        }
        val stream = try {
            m.openStream(SHELL_SERVICE + command)
        } catch (first: Throwable) {
            Log.w(TAG, "shell stream failed, reconnecting once", first)
            connect()?.let { return ShellExecResult(-1, it) }
            try {
                m.openStream(SHELL_SERVICE + command)
            } catch (second: Throwable) {
                return ShellExecResult(-1, "shell 执行失败：" + (second.message ?: second.javaClass.simpleName))
            }
        }
        val output = StringBuilder()
        val done = CountDownLatch(1)
        var failure: Throwable? = null
        val reader = Thread({
            try {
                val buffer = ByteArray(4096)
                while (true) {
                    val count = stream.read(buffer, 0, buffer.size)
                    if (count < 0) break
                    if (count > 0) synchronized(output) { output.append(String(buffer, 0, count)) }
                }
            } catch (t: Throwable) {
                // 对端关流（Stream closed.）在超时强关时属正常收尾，统一收敛给主线程判定。
                failure = t
            } finally {
                runCatching { stream.close() }
                done.countDown()
            }
        }, "dsh-adb-shell-read")
        reader.isDaemon = true
        reader.start()
        val finished = try {
            done.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        }
        if (!finished) {
            runCatching { stream.close() }
            val partial = synchronized(output) { output.toString() }
            return ShellExecResult(-1, "shell 读取超时 ${timeoutMs}ms" +
                if (partial.isBlank()) "" else "（已读部分：${partial.take(200)}）")
        }
        val text = synchronized(output) { output.toString() }
        failure?.let {
            return ShellExecResult(-1, (it.message ?: it.javaClass.simpleName) + "；输出：$text")
        }
        return ShellExecResult(0, text)
    }

    /**
     * 执行拉起命令并尽量排空输出。后台进程可能占着流上的 fd 让 read 无限阻塞，
     * 所以读取放到独立线程，[launchTimeoutMs] 后强制关流（close 发 CLSE）继续走探活；
     * 必须走 v2 raw 服务：v1 下 EMUI 10 adbd 会在 sh 退出瞬间回收整个进程组（实测 CLSE +16ms 守护即死），
     * v2 与 PC adb CLI 同路径，配合 setsid 脱离后守护可长期存活（HONOR KKG-AN00 实测）。
     */
    override fun launchDaemon(command: String): String? {
        val output = StringBuilder()
        var failure: Throwable? = null
        val done = CountDownLatch(1)
        val stream = try {
            manager().openStream(SHELL_SERVICE + command)
        } catch (e: Exception) {
            Log.w(TAG, "launch failed", e)
            return "shell 执行失败：" + (e.message ?: e.javaClass.simpleName)
        }
        val reader = Thread({
            try {
                val buffer = ByteArray(4096)
                while (true) {
                    val count = stream.read(buffer, 0, buffer.size)
                    if (count < 0) break
                    if (count > 0) output.append(String(buffer, 0, count))
                }
            } catch (e: Throwable) {
                // 流被对端关闭（Stream closed.）属正常收尾；其余记日志
                failure = e
            } finally {
                runCatching { stream.close() }
                done.countDown()
            }
        }, "dsh-adb-launch-read")
        reader.isDaemon = true
        reader.start()
        if (!done.await(launchTimeoutMs, TimeUnit.MILLISECONDS)) {
            runCatching { stream.close() }
            Log.i(TAG, "launch read still blocked after " + launchTimeoutMs + "ms; force-closed stream, probing anyway")
        }
        val preview = output.toString().trim()
        if (preview.isNotEmpty()) Log.i(TAG, "launch output: " + preview.take(600))
        failure?.let { Log.d(TAG, "launch stream ended: " + it.message) }
        // 不再把任何非空输出当失败：daemon 用 setsid 脱离后 shell 流可能残留零碎输出，
        // 真正的存活判定交给 probeDaemon；这里只透出日志。
        return null
    }

    override fun probeDaemon(port: Int, token: String?): Boolean {
        val t0 = System.currentTimeMillis()
        return try {
            // 探活窗口必须短：BroadcastReceiver.goAsync 的宽限期只有 ~10s，超时后进程进 cached/freezer，
            // probe 线程被内核冻结、token 永远落不了盘（实测 ColorOS 冻结后线程 S 态挂死）。
            // 500ms connect + 1500ms read 足以确认本地端口存活；真正的业务调用走全局默认超时。
            ShellDaemonClient(port = port, token = token, connectTimeoutMs = 500, readTimeoutMs = 1_500)
                .use { it.handshake() }
            Log.i(TAG, "probe ok port=" + port + " +" + (System.currentTimeMillis() - t0) + "ms")
            true
        } catch (e: ShellDaemonException) {
            Log.i(TAG, "probe fail(SDE) port=" + port + " +" + (System.currentTimeMillis() - t0) + "ms: " + e.message)
            false
        } catch (e: Exception) {
            Log.i(TAG, "probe fail(EX) port=" + port + " +" + (System.currentTimeMillis() - t0) + "ms: " + e.javaClass.simpleName + ": " + e.message)
            false
        }
    }

    override fun close() {
        runCatching { manager?.close() }
        manager = null
    }

    companion object {
        private const val TAG = "LibAdbTransport"
        // Android 8.1+ adbd 支持 v2；v1 旧服务会在 sh 退出的瞬间回收整个进程组，
        // 后台守护来不及 setsid 脱离就被杀（实测 CLSE 仅 +16ms）。v2 raw 与 PC adb CLI 同路径。
        private const val SHELL_SERVICE = "shell,v2,raw:"
    }
}
