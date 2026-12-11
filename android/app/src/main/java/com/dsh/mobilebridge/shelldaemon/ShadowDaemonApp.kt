// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 把刀2 的四块能力（屏管理 / 注入 / 文本 / 截屏）注册成 JSON-RPC 方法。
 * 纯装配层：不碰 framework，所有依赖通过构造注入，因此可用 fake 全链路单测。
 *
 * S4 起这里同时是"固定动词契约"的装配边界：只注册 ShadowVerbs.ALLOWED 里的名字，
 * 敏感动词统一过交还/确认闸。策略判定本身是纯函数，见 ShadowVerbs.kt。
 */
class ShadowDaemonApp(
  private val displays: VirtualDisplayManager,
  private val injector: InputInjector,
  private val text: TextInjection,
  private val screen: ScreenService,
  /** 交还与确认策略；默认实例即"锁屏/安全/敏感前台必须交还，显式 flag 才需确认"。 */
  private val handoffPolicy: HandoffPolicy = HandoffPolicy,
  /** 安全锁屏界面（Keyguard secure）。四项状态缺省 false，保持既有调用的回归语义。 */
  private val isSecure: () -> Boolean = { false },
  private val isLocked: () -> Boolean = { false },
  private val foregroundSensitive: () -> Boolean = { false },
) {
  companion object {
    /** S4：单次注入文本的最大字符数。 */
    const val MAX_TEXT_CHARS = 4096

    /**
     * 交还提示：告诉上层"请把用户带回主屏"。守护自己绝不切前台、绝不注入，
     * 因为 shell uid 没有合法的 Activity 启动身份（见 spec Non-goals）。
     */
    const val FOREGROUND_HINT = "activate_main_activity"

    /** handoff_to_main 未带 reason 时的默认值。 */
    const val DEFAULT_HANDOFF_REASON = "caller_requested"
  }

  fun handler(): RpcHandler {
    val handler = RpcHandler()

    /**
     * 固定动词闸（装配期）：任何不在契约里的名字在这里就 fail-fast，
     * 而不是等客户端调用时才发现"注册了一个意外能力"。
     *
     * 刻意不启用 RpcHandler 的运行时白名单：未知方法仍返回 -32601 method_not_found，
     * 这是既有 JSON-RPC 协议语义和现有测试的契约；FORBIDDEN_VERB 供需要严格模式的
     * 调用方显式开启（RpcHandler(allowedVerbs = ShadowVerbs.ALLOWED)）。
     */
    fun registerVerb(name: String, method: RpcMethod) {
      require(ShadowVerbs.isAllowed(name)) { "verb outside fixed contract: $name" }
      handler.register(name, method)
    }

    /**
     * 敏感动词执行前的统一闸。先判交还（硬阻断），再判确认（软阻断）。
     *
     * 三项状态取 "本地 provider || 请求显式布尔" 的 OR：daemon 是独立 app_process，
     * 拿不到主 App 的无障碍窗口状态；上层知道当前锁屏/敏感页面时随请求带上即可，
     * daemon 继续保持纯 JVM，无需跨进程取状态。
     *
     * firstInAppAction / labelSensitive 也只从请求参数显式读取；缺省 false，
     * 避免默认策略把既有 tap/type 调用误判成 CONFIRM_REQUIRED（false positive）。
     * 闸在参数校验与 displays.resolve 之前，命中时既不建屏也不产生任何 input.motions。
     */
    fun guardSensitive(verb: String, params: JsonValue.Obj?) {
      val secure = isSecure() || (params?.bool("secure") ?: false)
      val locked = isLocked() || (params?.bool("locked") ?: false)
      val foregroundSensitiveNow = foregroundSensitive() || (params?.bool("foregroundSensitive") ?: false)
      if (handoffPolicy.mustHandBack(secure, locked, foregroundSensitiveNow)) {
        throw RpcException(
          RpcErrors.HANDOFF_REQUIRED,
          "handoff_required",
          "handoff_required: $verb",
          jsonObj(
            "hint" to jsonStr(FOREGROUND_HINT),
            "verb" to jsonStr(verb),
            "secure" to jsonBool(secure),
            "locked" to jsonBool(locked),
            "foreground_sensitive" to jsonBool(foregroundSensitiveNow),
          ),
        )
      }
      val firstInAppAction = params?.bool("firstInAppAction") ?: false
      val labelSensitive = params?.bool("labelSensitive") ?: false
      if (handoffPolicy.needsConfirm(ShadowVerbs.riskOf(verb) ?: Risk.SAFE, firstInAppAction, labelSensitive)) {
        throw RpcException(
          RpcErrors.CONFIRM_REQUIRED,
          "confirm_required",
          "confirm_required: $verb",
          jsonObj(
            "hint" to jsonStr(FOREGROUND_HINT),
            "verb" to jsonStr(verb),
            "first_in_app_action" to jsonBool(firstInAppAction),
            "label_sensitive" to jsonBool(labelSensitive),
          ),
        )
      }
    }

    registerVerb("display_list") { _ ->
      val items = JsonValue.Arr()
      displays.list().forEach { items.add(it.toJson()) }
      jsonObj("ok" to jsonBool(true), "displays" to items)
    }
    registerVerb("tap") { params ->
      guardSensitive("tap", params)
      // 先校验坐标，再解析屏：避免参数非法时顺手创建出一块默认屏。
      val x = Params.requireCoordinate(params, "x")
      val y = Params.requireCoordinate(params, "y")
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.tap(display.id, x, y)
    }
    registerVerb("swipe") { params ->
      guardSensitive("swipe", params)
      val x1 = Params.requireCoordinate(params, "x1")
      val y1 = Params.requireCoordinate(params, "y1")
      val x2 = Params.requireCoordinate(params, "x2")
      val y2 = Params.requireCoordinate(params, "y2")
      val duration = if (params == null || params["durationMs"] == null) 200 else Params.requireInt(params, "durationMs")
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.swipe(display.id, x1, y1, x2, y2, duration)
    }
    registerVerb("type") { params ->
      guardSensitive("type", params)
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
    registerVerb("press_key") { params ->
      guardSensitive("press_key", params)
      val name = Params.requireString(params, "key")
      val keyCode = KeyCodes.resolve(name)
        ?: throw RpcException(RpcErrors.UNKNOWN_KEY, "unknown_key", "unknown key name: " + name)
      val display = displays.resolve(Params.optionalDisplayId(params))
      injector.pressKey(display.id, keyCode)
    }
    registerVerb("screenshot") { params ->
      val display = displays.resolve(Params.optionalDisplayId(params))
      screen.screenshot(display.id)
    }
    registerVerb("ui_tree") { params ->
      val display = displays.resolve(Params.optionalDisplayId(params))
      screen.uiTree(display.id)
    }

    // S4：自描述动词表。客户端先读 status 再决定能发什么，而不是靠方法名猜。
    registerVerb("status") { _ ->
      val verbs = JsonValue.Arr()
      val risks = JsonValue.Obj()
      ShadowVerbs.ALLOWED.forEach { verb ->
        verbs.add(jsonStr(verb))
        val risk = ShadowVerbs.riskOf(verb) ?: Risk.SAFE
        risks.put(verb, jsonStr(risk.name))
      }
      jsonObj(
        "ok" to jsonBool(true),
        "revision" to jsonStr(ShadowVerbs.REVISION),
        "verbs" to verbs,
        "risk" to risks,
        // 两个字段名并存：老客户端读 policy，新客户端读 policyVersion。
        "policy" to jsonStr(HandoffPolicy.VERSION),
        "policyVersion" to jsonStr(HandoffPolicy.VERSION),
      )
    }

    // S4：交还通知。守护只返回提示，不切前台、不注入——执行交还是上层的职责。
    registerVerb("handoff_to_main") { params ->
      val reason = params?.string("reason") ?: DEFAULT_HANDOFF_REASON
      jsonObj(
        "ok" to jsonBool(true),
        "handoff" to jsonBool(true),
        "reason" to jsonStr(reason),
        "foregroundHint" to jsonStr(FOREGROUND_HINT),
      )
    }
    return handler
  }
}
