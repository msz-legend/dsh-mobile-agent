// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge

import com.dsh.mobilebridge.shelldaemon.ShellDaemonClient
import com.dsh.mobilebridge.shelldaemon.ShellDaemonException

/**
 * App 侧的守护桥（A3）：手机 App 连 127.0.0.1:43110，把 PC 经 WS 下发的 shell_rpc 转给守护，
 * 再把结果原样回给 [com.dsh.mobilebridge.InstructionExecutor]。
 *
 * 为什么是 App 桥接而不是 adb forward 直连：走现有 WS 隧道就自动继承配对鉴权/审批/断线重连，
 * PC 端零改动；adb forward 会把守护端口暴露到 PC 的 localhost，且断连恢复要另写一份。
 *
 * 生命周期：守护由 PC 网关经 ADB 拉起（A2），App 只负责连接。首次调用时 ping 一次确认对端，
 * 链路错误（连不上/超时）会重置连接，下一次调用自动重连。
 */
object ShellDaemonBridge {
  private val lock = Any()
  private var client: ShellDaemonClient = ShellDaemonClient()
  private var handshakeProto: Int? = null

  /** S1：当前客户端装配时使用的 token；call() 带 token 变化时重建客户端。 */
  private var currentToken: String? = null

  /**
   * 自启守护模式下 PC 不持有 token：指令里写 [AUTH_TOKEN_LOCAL] 表示「用 App 自己保存的 token」。
   * 由 DshApplication 注入读取器（懒加载 EncryptedSharedPreferences，避免拖慢冷启动）。
   */
  const val AUTH_TOKEN_LOCAL = "@local"

  @Volatile
  var localTokenProvider: (() -> String?)? = null

  private fun requireLocalToken(): String =
    localTokenProvider?.invoke()
      ?: throw ShellDaemonException(
        ShellDaemonException.CODE_UNREACHABLE,
        "daemon_unavailable",
        "本机还没有自启过 shell daemon（没有本地 token），请先在「设备画像 → 无线调试自启守护」中完成一次自启",
      )

  /** 守护协议版本；未握手返回 null（用于状态展示）。 */
  val proto: Int?
    get() = synchronized(lock) { handshakeProto }

  val connected: Boolean
    get() = synchronized(lock) { client.isConnected() }

  /**
   * 调一次守护方法，返回 result 的 JSON 文本。
   *
   * @param authToken S1：守护握手 token（32-128 hex）；非空且与当前 token 不同时重建客户端。
   * @throws ShellDaemonException 链路失败（code=-1）或守护返回的 JSON-RPC 错误。
   */
  fun call(method: String, paramsJson: String? = null, authToken: String? = null): String = synchronized(lock) {
    val resolvedToken = if (authToken == AUTH_TOKEN_LOCAL) requireLocalToken() else authToken
    if (resolvedToken != currentToken) {
      currentToken = resolvedToken
      resetLocked()
    }
    ensureHandshakeLocked()
    try {
      client.call(method, paramsJson)
    } catch (error: ShellDaemonException) {
      if (error.code == ShellDaemonException.CODE_UNREACHABLE) resetLocked()
      throw error
    }
  }

  /** 丢弃当前连接（例如守护被重启后）。 */
  fun reset() = synchronized(lock) { resetLocked() }

  private fun ensureHandshakeLocked() {
    if (handshakeProto != null && client.isConnected()) return
    handshakeProto = null
    try {
      handshakeProto = client.handshake()
    } catch (error: ShellDaemonException) {
      resetLocked()
      throw error
    }
  }

  private fun resetLocked() {
    handshakeProto = null
    client.close()
    client = ShellDaemonClient(token = currentToken)
  }
}
