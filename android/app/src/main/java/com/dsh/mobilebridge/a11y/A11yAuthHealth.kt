// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

/**
 * 无障碍授权健康卡自检：纯函数分类，零 Android 依赖，便于 JVM 单测。
 *
 * 背景：ColorOS 等 ROM 在系统升级/重置或强制停止后可能清空无障碍授权，
 * 或把服务留在启用列表里却不再绑定（「此服务出现故障」）。只看 Settings.Secure
 * 会漏报后者，只看当前绑定又分不清「从未开启」与「曾被开启但被清空」。
 * 因此自检同时读三个可观测信号：
 * - [listed]：组件名是否仍在 Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
 * - [bound]：系统当前是否真的绑定了服务（AccessibilityManager 或进程内 serviceRef）
 * - [everBound]：历史上是否曾成功绑定过（由 AccessibilityServiceImpl.onServiceConnected
 *   落到加密 SharedPreferences，跨进程重启/系统升级保留）
 */
object A11yAuthHealth {
    enum class State {
        /** 服务已绑定，健康。 */
        BOUND,
        /** 曾绑定过，但启用列表已不含本服务：系统升级/重置清空的典型症状。 */
        WIPED,
        /** 启用列表含本服务，但当前未绑定：ROM 标成「无法运行」或崩溃后未重绑。 */
        ENABLED_UNBOUND,
        /** 从未绑定过且未列入：尚未开启。 */
        NEVER_ENABLED,
    }

    data class Snapshot(
        val listed: Boolean,
        val bound: Boolean,
        val everBound: Boolean,
    )

    /**
     * 绑定状态优先于列表：部分 ROM 的 Secure 字符串延迟写入，服务已连上但列表暂未反映，
     * 此时不能误报「授权被清空」。
     */
    fun classify(snapshot: Snapshot): State = when {
        snapshot.bound -> State.BOUND
        !snapshot.listed && snapshot.everBound -> State.WIPED
        snapshot.listed -> State.ENABLED_UNBOUND
        else -> State.NEVER_ENABLED
    }

    fun classify(listed: Boolean, bound: Boolean, everBound: Boolean): State =
        classify(Snapshot(listed, bound, everBound))

    /** 除健康态外，其余三态都需要用户去系统设置页重新确认/开启。 */
    fun needsUserAction(state: State): Boolean = state != State.BOUND
}
