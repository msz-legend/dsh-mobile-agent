// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 刀2 的公共契约层：只放接口/数据类/纯函数，**不要**在这里加 framework 依赖，
 * 否则 JVM 单测会撞上 android.jar 的 "Stub!" 异常。
 * 本文件由主控维护；并行开发时各子任务只读不改。
 */

/** 守护自己创建的虚拟屏。 */
data class DisplayInfo(
  val id: Int,
  val width: Int,
  val height: Int,
  val dpi: Int,
  val flags: Int,
  /** true 表示反射 hidden flags 失败、已降级到基础 flags。 */
  val degraded: Boolean,
) {
  fun toJson(): JsonValue = jsonObj(
    "id" to jsonInt(id),
    "width" to jsonInt(width),
    "height" to jsonInt(height),
    "dpi" to jsonInt(dpi),
    "flags" to jsonInt(flags),
    "degraded" to jsonBool(degraded),
  )
}

/**
 * 屏后端。真机实现走 DisplayManager + Surface，单测用 fake。
 * 实现方只要抛异常，VirtualDisplayManager 负责翻译成 RpcException。
 */
interface DisplayBackend {
  /** useHiddenFlags=true 时尝试 reflection 出来的 hidden flag 组合。 */
  fun create(width: Int, height: Int, dpi: Int, useHiddenFlags: Boolean): DisplayInfo

  fun list(): List<DisplayInfo>

  fun release(id: Int): Boolean
}

/** 输入后端。真机实现走 InputManager，单测用 fake 记录调用序列。 */
interface InputBackend {
  fun injectMotion(
    displayId: Int,
    action: Int,
    x: Float,
    y: Float,
    downTimeMillis: Long,
    eventTimeMillis: Long,
  ): Boolean

  fun injectKey(displayId: Int, keyCode: Int, metaState: Int): Boolean

  /** KeyCharacterMap 合成整串文本；不支持（无 key 映射）时返回 false。 */
  fun typeViaKeyCharacterMap(displayId: Int, text: String): Boolean

  /** 剪贴板 + 粘贴快捷键；不支持时返回 false。 */
  fun typeViaClipboard(displayId: Int, text: String): Boolean

  /** 逐字符 keyevent，返回成功注入的字符数（0 表示全失败）。 */
  fun typeViaPerCharKeyEvents(displayId: Int, text: String): Int
}

/** 截屏后端：返回 PNG 字节；失败抛异常。 */
interface CaptureBackend {
  fun capturePng(displayId: Int): ByteArray
}

/** UI 树来源。MVP 里守护进程无 AccessibilityService，返回 "[]" 即可。 */
interface UiTreeBackend {
  fun dumpJson(displayId: Int): String
}

/** 从 PNG 头读出宽高（不依赖 Bitmap，纯 JVM 可测）。 */
object PngSize {
  fun of(png: ByteArray): Pair<Int, Int>? {
    if (png.size < 24) return null
    // 注意：PNG 魔数首字节 0x89 超出 Byte 有符号范围，必须按无符号比较（0x89.toByte() == -119）。
    if (!((png[0].toInt() and 0xFF) == 0x89 && png[1].toInt() == 0x50 && png[2].toInt() == 0x4E && png[3].toInt() == 0x47)) {
      return null
    }
    // IHDR 紧跟 8 字节签名 + 4 字节长度 + 4 字节 "IHDR"：宽在高 4 字节、高在其后。
    val width = readInt(png, 16)
    val height = readInt(png, 20)
    if (width <= 0 || height <= 0) return null
    return width to height
  }

  private fun readInt(bytes: ByteArray, offset: Int): Int {
    var value = 0
    for (i in 0 until 4) {
      value = (value shl 8) or (bytes[offset + i].toInt() and 0xFF)
    }
    return value
  }
}

/** JSON-RPC params 校验：失败一律 RpcException(-32602 invalid_params)。 */
object Params {
  /** S7：坐标绝对值上限。 */
  const val MAX_COORDINATE = 100_000f

  fun of(params: JsonValue?): JsonValue.Obj? = params as? JsonValue.Obj

  fun requireObj(params: JsonValue?): JsonValue.Obj =
    of(params) ?: throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "params must be an object")

  fun requireInt(params: JsonValue.Obj?, name: String): Int =
    (params?.get(name) as? JsonValue.Num)?.toIntOrNull()
      ?: throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "missing or non-integer param: " + name)

  fun requireNumber(params: JsonValue.Obj?, name: String): Float =
    (params?.get(name) as? JsonValue.Num)?.toDoubleOrNull()?.toFloat()
      ?: throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "missing or non-numeric param: " + name)

  fun requireString(params: JsonValue.Obj?, name: String): String =
    (params?.get(name) as? JsonValue.Str)?.value
      ?: throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "missing or non-string param: " + name)

  /**
   * S7：坐标必须在有限范围内（NaN/Infinity/超界值会让 InputDispatcher 注入异常坐标）。
   * 复用 [requireNumber]，非数字同样按 invalid_params 抛出。
   */
  fun requireCoordinate(params: JsonValue.Obj?, name: String): Float {
    val value = requireNumber(params, name)
    if (!value.isFinite() || kotlin.math.abs(value) > MAX_COORDINATE) {
      throw RpcException(
        RpcErrors.INVALID_PARAMS,
        "invalid_params",
        "coordinate out of range: " + name,
      )
    }
    return value
  }

  /** displayId 缺省时返回 null，由调用方回落到默认屏。 */
  fun optionalDisplayId(params: JsonValue.Obj?): Int? {
    val value = params?.get("displayId") ?: return null
    if (value is JsonValue.Null) return null
    if (value !is JsonValue.Num) {
      throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "displayId must be an integer")
    }
    return value.toIntOrNull()
      ?: throw RpcException(RpcErrors.INVALID_PARAMS, "invalid_params", "displayId must be an integer")
  }
}
