// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 虚拟屏管理层（刀2）：在 [DisplayBackend] 之上实现
 * hidden flags 尝试 → 基础 flags 降级 → rom_check_failed 结构化错误的翻译，
 * 并维护默认屏与已创建屏列表。
 *
 * 纯逻辑：本文件**禁止** import android.*，framework 交互全部经 Contracts.kt 的接口；
 * 真机实现见 AndroidDisplayBackend.kt，单测用 fake DisplayBackend。
 */
class VirtualDisplayManager(
  private val backend: DisplayBackend,
  private val fingerprint: () -> String,
) {
  private val created: MutableList<DisplayInfo> = mutableListOf()

  /** 懒创建的默认屏（720x1600/420），关闭守护时由 releaseAll() 清空。 */
  private var defaultDisplay: DisplayInfo? = null

  /**
   * 三级创建：
   * 1. hidden flags（TRUSTED|OWN_FOCUS|PUBLIC…），真机输入注入/焦点依赖它；
   * 2. hidden 抛 Exception 后降级基础 flags，并标记 degraded=true；
   * 3. 两次都失败 → RpcException(ROM_CHECK_FAILED)，data 带 Build.FINGERPRINT。
   *
   * Error（OOM 等）不吞，直接向上抛，避免把真故障误报成 ROM 不支持。
   */
  @Synchronized
  fun create(width: Int, height: Int, dpi: Int): DisplayInfo {
    val info: DisplayInfo = try {
      backend.create(width, height, dpi, useHiddenFlags = true)
    } catch (hiddenError: Exception) {
      try {
        backend.create(width, height, dpi, useHiddenFlags = false).copy(degraded = true)
      } catch (fallbackError: Exception) {
        throw creationFailed(hiddenError, fallbackError)
      }
    }
    created.add(info)
    return info
  }

  @Synchronized
  fun list(): List<DisplayInfo> = created.toList()

  /** 无 displayId 的指令回落到默认屏；懒创建且只创建一次。 */
  @Synchronized
  fun ensureDefault(): DisplayInfo {
    defaultDisplay?.let { return it }
    val info = create(DEFAULT_WIDTH, DEFAULT_HEIGHT, DEFAULT_DPI)
    defaultDisplay = info
    return info
  }

  /**
   * displayId 解析：null → 默认屏；找不到（客户端传了别人的/已释放的 id）→ display_error，
   * data.available 列出当前守护自己创建的屏，便于客户端自愈。
   */
  @Synchronized
  fun resolve(displayId: Int?): DisplayInfo {
    if (displayId == null) return ensureDefault()
    created.firstOrNull { it.id == displayId }?.let { return it }

    val available = JsonValue.Arr()
    created.forEach { available.add(jsonInt(it.id)) }
    throw RpcException(
      RpcErrors.DISPLAY_ERROR,
      "display_error",
      "unknown displayId: " + displayId,
      jsonObj("available" to available),
    )
  }

  /** 关闭守护时释放全部虚拟屏；单个 release 失败不影响其余，最后清空默认屏缓存。 */
  @Synchronized
  fun releaseAll() {
    for (info in created) {
      try {
        backend.release(info.id)
      } catch (_: Exception) {
        // 释放失败不阻断收尾：进程退出后系统会回收虚拟屏。
      }
    }
    created.clear()
    defaultDisplay = null
  }

  /**
   * rom_check_failed 同时带上两级的失败原因：现场只有 FINGERPRINT 时，兼容性报告无法定位
   * 是 hidden flags 缺失还是系统拒绝创建（权限/ROM 改动），这两种修复方向完全不同。
   */
  private fun creationFailed(hiddenError: Exception, fallbackError: Exception): RpcException = RpcException(
    RpcErrors.ROM_CHECK_FAILED,
    "rom_check_failed",
    "virtual display creation failed",
    jsonObj(
      "fingerprint" to jsonStr(fingerprint()),
      "hidden_reason" to jsonStr(describe(hiddenError)),
      "fallback_reason" to jsonStr(describe(fallbackError)),
    ),
  )

  private fun describe(error: Exception): String {
    val message = error.message ?: ""
    val head = if (message.isEmpty()) error.javaClass.simpleName else error.javaClass.simpleName + ": " + message
    // 只取前几帧：现场报告要的是「谁拒的」，完整栈进日志即可（这里没有日志设施）。
    val frames = error.stackTrace.take(5).joinToString(" <-") { it.className + "." + it.methodName + ":" + it.lineNumber }
    return if (frames.isEmpty()) head else head + " @ " + frames
  }

  companion object {
    const val DEFAULT_WIDTH = 720
    const val DEFAULT_HEIGHT = 1600
    const val DEFAULT_DPI = 420
  }
}
