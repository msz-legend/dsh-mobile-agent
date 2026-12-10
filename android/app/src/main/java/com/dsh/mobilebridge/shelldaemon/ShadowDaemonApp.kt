// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 把刀2 的四块能力（屏管理 / 注入 / 文本 / 截屏）注册成 JSON-RPC 方法。
 * 纯装配层：不碰 framework，所有依赖通过构造注入，因此可用 fake 全链路单测。
 */
class ShadowDaemonApp(
  private val displays: VirtualDisplayManager,
  private val injector: InputInjector,
  private val text: TextInjection,
  private val screen: ScreenService,
) {
  companion object {
    /** S4：单次注入文本的最大字符数。 */
    const val MAX_TEXT_CHARS = 4096
  }
  fun handler(): RpcHandler {
    val handler = RpcHandler()
    handler.register("display_list") { _ ->
      val items = JsonValue.Arr()
      displays.list().forEach { items.add(it.toJson()) }
      jsonObj("ok" to jsonBool(true), "displays" to items)
    }
    handler.register("tap") { params ->
      // 先校验坐标，再解析屏：避免参数非法时顺手创建出一块默认屏。
      val x = Params.requireCoordinate(params, "x")
      val y = Params.requireCoordinate(params, "y")
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.tap(display.id, x, y)
    }
    handler.register("swipe") { params ->
      val x1 = Params.requireCoordinate(params, "x1")
      val y1 = Params.requireCoordinate(params, "y1")
      val x2 = Params.requireCoordinate(params, "x2")
      val y2 = Params.requireCoordinate(params, "y2")
      val duration = if (params == null || params["durationMs"] == null) 200 else Params.requireInt(params, "durationMs")
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.swipe(display.id, x1, y1, x2, y2, duration)
    }
    handler.register("type") { params ->
      val content = Params.requireString(params, "text")
      // S4：无上限文本会拖垮 KeyCharacterMap 合成与注入链路，先挡再投。
      if (content.length > MAX_TEXT_CHARS) {
        throw RpcException(
          RpcErrors.INVALID_PARAMS,
          "invalid_params",
          "text too long: " + content.length + " > " + MAX_TEXT_CHARS,
        )
      }
      val display = displays.resolve(Params.optionalDisplayId(params))
      text.type(display.id, content)
    }
    handler.register("press_key") { params ->
      val name = Params.requireString(params, "key")
      val keyCode = KeyCodes.resolve(name)
      ?: throw RpcException(RpcErrors.UNKNOWN_KEY, "unknown_key", "unknown key name: " + name)
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.pressKey(display.id, keyCode)
    }
    handler.register("screenshot") { params ->
      val display = displays.resolve(Params.optionalDisplayId(params))
      screen.screenshot(display.id)
    }
    handler.register("ui_tree") { params ->
      val display = displays.resolve(Params.optionalDisplayId(params))
      screen.uiTree(display.id)
    }
    return handler
  }
}
