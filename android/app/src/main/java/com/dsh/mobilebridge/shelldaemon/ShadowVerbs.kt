// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * S4 固定动词契约。
 *
 * 为什么要有这一层：shell daemon 跑在 shell uid 的 app_process 里，能力面比主 App 更"裸"，
 * 如果客户端可以靠猜方法名去发现/调用任意入口，等于把注入能力暴露成可枚举接口。
 * 因此把动词集合、风险分级、交还策略集中成纯逻辑常量，装配层和分派层都从这里取，
 * 避免"注册了一个名字但没进契约"这种静默越界。
 *
 * 本文件禁止 import android.*：JVM 单测直接构造这些对象，不能撞 android.jar 的 Stub!。
 */
object ShadowVerbs {
  /**
   * 守护允许暴露的固定动词全集（9 个）。
   *
   * ping 不在表里：它是 JSON-RPC 链路保活方法，由 RpcHandler 无条件保留，
   * 不属于"虚拟屏操作"的能力面，也不参与风险分级。
   */
  val ALLOWED: Set<String> =
    setOf(
      "display_list",
      "tap",
      "swipe",
      "type",
      "press_key",
      "screenshot",
      "ui_tree",
      "handoff_to_main",
      "status",
    )

  /** 契约版本号：客户端靠它判断动词表语义是否变化，而不是靠方法名猜。 */
  const val REVISION = "dsh-shadow-1"

  /** 显式分级表：按名字归类容易漏（status 也是读却常被误标），所以逐项写死。 */
  private val RISKS: Map<String, Risk> =
    mapOf(
      "display_list" to Risk.SAFE,
      "tap" to Risk.SENSITIVE,
      "swipe" to Risk.SENSITIVE,
      "type" to Risk.SENSITIVE,
      "press_key" to Risk.SENSITIVE,
      "screenshot" to Risk.SAFE,
      "ui_tree" to Risk.SAFE,
      "handoff_to_main" to Risk.HANDOFF_ONLY,
      "status" to Risk.SAFE,
    )

  fun isAllowed(verb: String): Boolean = verb in ALLOWED

  /** 未知动词回落到 SAFE 是错的：调用方必须显式处理，故返回 null 让上层决定。 */
  fun riskOf(verb: String): Risk? = RISKS[verb]

  /** status 响应用的稳定快照，顺序与 [ALLOWED] 一致，便于逐字断言。 */
  fun riskMap(): Map<String, Risk> = RISKS
}

/**
 * 动词风险等级。
 * - SENSITIVE：会改变界面/输入状态，必须过交还与确认闸；
 * - SAFE：只读（含 status/handoff_to_main 之外的查询），不改界面；
 * - HANDOFF_ONLY：本身就是一个"交还通知"，永不触发注入，也不该再要求确认。
 */
enum class Risk { SAFE, SENSITIVE, HANDOFF_ONLY }

/**
 * 交还策略（对应 dsh-go 的 BackgroundPolicy.mustHandBack）。
 *
 * 为什么在守护侧也做一遍：无障碍主 driver 是主路径，但 shell daemon 也能独立接受 TCP 连接。
 * 如果只有上层判断，绕过上层直连守护的调用方就会在锁屏/安全界面上盲注入。
 * 这里只做判定，不执行任何切前台动作——切前台必须留给有权限的上层（见 spec Non-goals）。
 */
object HandoffPolicy {
  /** 策略语义版本，随 status 一起返回，便于客户端区分"动词名相同但判定变了"。 */
  const val VERSION = "dsh-handoff-1"

  /**
   * 锁屏、安全界面、前台敏感页面，任一命中都必须交还用户主屏。
   * 用 OR 而不是优先级判断：三项现象可能同时出现，任何一项都足以让盲操作失去意义。
   */
  fun mustHandBack(
    secure: Boolean,
    locked: Boolean,
    foregroundSensitive: Boolean,
  ): Boolean = secure || locked || foregroundSensitive

  /**
   * 是否需要上层确认。只有改变界面的动词才需要；读操作（screenshot/ui_tree/status）
   * 和 handoff_to_main 自身都不该弹确认，否则会把只读诊断流程也卡住。
   *
   * 注意这里是纯函数：firstInAppAction / labelSensitive 由调用方显式传入，
   * 默认 false 保证既有调用不会收到 false positive 的 -32008。
   */
  fun needsConfirm(
    risk: Risk,
    firstInAppAction: Boolean,
    labelSensitive: Boolean,
  ): Boolean = risk == Risk.SENSITIVE && (firstInAppAction || labelSensitive)
}
