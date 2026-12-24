// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONObject

/**
 * 手机端「个人智能体」页面与已认证 WebSocket 控制通道之间的轻量数据面总线。
 *
 * 页面只通过 [send] 发帧、通过 [onState] 接收 PC 下发的脱敏状态快照；
 * 绑定由 [com.dsh.mobilebridge.ConnectionController] 在连接建立/断开时维护，
 * 不引入 HTTP 管理面，也不新增鉴权体系。
 */
object PersonalAgentBus {
    /** PC 下发的 personal_agent_state 帧回调，仅在主线程分发给当前页面。 */
    @Volatile var onState: ((JSONObject) -> Unit)? = null

    @Volatile private var sender: ((String) -> Boolean)? = null

    fun bind(send: (String) -> Boolean) {
        sender = send
    }

    fun unbind() {
        sender = null
    }

    fun send(text: String): Boolean = sender?.invoke(text) ?: false

    fun dispatchState(json: JSONObject) {
        onState?.invoke(json)
    }
}
