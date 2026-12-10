// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 真机截屏后端：帧由 [SurfaceStore] 里对应虚拟屏的 [DisplayFrameSource] 持续取出，
 * 本类只负责「要一帧 PNG」。
 *
 * 历史：早期版本用 PixelCopy 抓 Surface，但虚拟屏的 ImageReader Surface 通常返回
 * ERROR_SOURCE_INVALID（无窗口 SurfaceControl 无法镜像），真机上必然失败；
 * 改为直接消费 ImageReader 的帧（与 scrcpy/ShadowAuto 的做法一致）。
 */
class AndroidCaptureBackend(
  private val surfaces: SurfaceStore,
) : CaptureBackend {
  override fun capturePng(displayId: Int): ByteArray {
    val source = surfaces.source(displayId)
      ?: throw IllegalStateException("display " + displayId + " has no frame source")
    return source.capturePng()
  }
}

/** 守护进程内没有 AccessibilityService，MVP 的 ui_tree 固定返回空数组（AC3.4 容错）。 */
object EmptyUiTree : UiTreeBackend {
  override fun dumpJson(displayId: Int): String = "[]"
}
