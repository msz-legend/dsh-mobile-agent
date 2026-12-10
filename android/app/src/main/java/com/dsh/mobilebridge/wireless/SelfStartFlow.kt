// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

sealed class SelfStartResult {
    /** 成功：daemon 已在 listen 且 ping 通过。 */
    data class Ready(val daemonPort: Int, val token: String) : SelfStartResult()

    /** 失败：stage 取值为 pairing / connect / launch / probe，message 直接给用户看。 */
    data class Failed(val stage: String, val message: String) : SelfStartResult()
}

/**
 * 与本机 ADB 守护进程交互的最小接口（pair → connect → shell 执行），
 * 抽出来是为了让流程可以完全用 fake 单测，不必依赖真机。
 */
interface WirelessAdbTransport {
    /** 返回 null 表示成功；否则是可直接展示的错误文案。 */
    fun pair(endpoint: PairingEndpoint, pairingCode: String): String?

    /** 用已保存的密钥连上 ADB（mDNS 解析 TLS connect 端口）。null 表示成功。 */
    fun connect(): String?

    /** 用 shell 服务执行命令；返回 null 表示命令已被接受。 */
    fun launchDaemon(command: String): String?

    /** 对 127.0.0.1:port 做一次 daemon ping；网络异常按 false 处理。 */
    fun probeDaemon(port: Int, token: String?): Boolean

    fun close()
}

/**
 * App 自启 shell daemon 的编排：
 * 校验输入 → 配对 → 连接 → 拉起 → 轮询 ping 直到就绪。
 *
 * 每一步都短路失败并带上阶段名，避免「配对失败也去 connect」这类连锁误导。
 * 所有与时间相关的行为通过注入的 sleep 控制，单测里不需要真的等待。
 */
class SelfStartFlow(
    private val transport: WirelessAdbTransport,
    private val sleepMs: (Long) -> Unit = { Thread.sleep(it) },
    private val probeAttempts: Int = 10,
    private val probeIntervalMs: Long = 400,
) {
    fun run(
        endpoint: PairingEndpoint,
        pairingCode: String,
        daemonPort: Int = DaemonLaunchSpec.DEFAULT_DAEMON_PORT,
        token: String,
        jarPath: String = DaemonLaunchSpec.DEFAULT_JAR_PATH,
        logRequests: Boolean = true,
    ): SelfStartResult {
        try {
            if (!PairingInput.isPairingCode(pairingCode)) {
                return SelfStartResult.Failed("validate", "配对码必须是 6 位数字")
            }
            if (!DaemonLaunchSpec.isValidToken(token)) {
                return SelfStartResult.Failed("validate", "daemon token 非法")
            }

            transport.pair(endpoint, pairingCode)?.let {
                return SelfStartResult.Failed("pairing", it)
            }
            transport.connect()?.let {
                return SelfStartResult.Failed("connect", it)
            }

            val command = try {
                DaemonLaunchSpec.buildShellCommand(
                    jarPath = jarPath,
                    port = daemonPort,
                    token = token,
                    logRequests = logRequests,
                )
            } catch (e: IllegalArgumentException) {
                return SelfStartResult.Failed("validate", e.message ?: "命令参数非法")
            }

            transport.launchDaemon(command)?.let {
                return SelfStartResult.Failed("launch", it)
            }

            repeat(probeAttempts.coerceAtLeast(1)) { attempt ->
                if (transport.probeDaemon(daemonPort, token)) {
                    return SelfStartResult.Ready(daemonPort, token)
                }
                if (attempt < probeAttempts - 1 && probeIntervalMs > 0) sleepMs(probeIntervalMs)
            }
            return SelfStartResult.Failed(
                "probe",
                "daemon 未在 $daemonPort 端口响应（尝试 $probeAttempts 次），请确认 $jarPath 已推送",
            )
        } catch (e: Exception) {
            return SelfStartResult.Failed("transport", e.message ?: e.javaClass.simpleName)
        } finally {
            runCatching { transport.close() }
        }
    }
}
