// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import java.util.Base64

/**
 * 截屏与 UI 树服务层（纯逻辑，无 android.* 依赖，JVM 单测可直接跑）。
 *
 * 两个后端都由 Contracts.kt 定义：
 * - [CaptureBackend] 负责取帧（真机实现见 AndroidCaptureBackend.kt）；
 * - [UiTreeBackend] 负责导出可访问性节点 JSON（MVP 守护进程内没有 AccessibilityService，
 *   真机默认用 EmptyUiTree）。
 *
 * 错误约定：screenshot 失败统一抛 RpcException(DISPLAY_ERROR)；uiTree 永不抛异常（AC3.4）。
 */
class ScreenService(
  private val capture: CaptureBackend,
  private val uiTree: UiTreeBackend,
) {

  /** screenshot：先做大小/PNG 头校验，再转 base64，避免把垃圾大字符串回给客户端。 */
  fun screenshot(displayId: Int): JsonValue {
    val png = try {
      capture.capturePng(displayId)
    } catch (error: Exception) {
      val detail = error.message ?: error.javaClass.simpleName
      throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "capture failed: " + detail)
    }

    // 帧上限 4MB：超限直接失败，绝不 base64（base64 会把体积再放大 1/3）。
    if (png.size > MAX_PNG_BYTES) {
      throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "screenshot too large")
    }

    // 历史：PngSize 曾因有符号 Byte 与 0x89 比较而恒返回 null，这里曾有一份重复的兜底解析；
    // 契约已修正，重复实现删除，避免两处解析规则各自漂移。
    val size = PngSize.of(png)
      ?: throw RpcException(RpcErrors.DISPLAY_ERROR, "display_error", "capture returned malformed png")
    val width = size.first
    val height = size.second

    return jsonObj(
      "ok" to jsonBool(true),
      "format" to jsonStr("png"),
      "width" to jsonInt(width),
      "height" to jsonInt(height),
      "bytes" to jsonInt(png.size),
      "dataBase64" to jsonStr(Base64.getEncoder().encodeToString(png)),
    )
  }

  /**
   * ui_tree：校验后端返回的 JSON；解析失败或顶层不是数组时返回空数组，绝不抛异常。
   * 成功时附带 count，便于客户端断言节点数。
   */
  fun uiTree(displayId: Int): JsonValue {
    val nodes: JsonValue.Arr = try {
      MiniJson.parse(uiTree.dumpJson(displayId)) as? JsonValue.Arr
    } catch (error: Exception) {
      null
    } ?: JsonValue.Arr()

    return jsonObj(
      "ok" to jsonBool(true),
      "nodes" to nodes,
      "count" to jsonInt(nodes.size),
    )
  }

  companion object {
    /** 4MB 帧上限（screenshot 结果里还要 base64，体积会进一步膨胀）。 */
    private const val MAX_PNG_BYTES = 4 * 1024 * 1024
  }
}
