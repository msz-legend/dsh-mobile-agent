// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.Context
import com.dsh.mobilebridge.control.ActionResult
import com.dsh.mobilebridge.control.InstructionFrame
import com.dsh.mobilebridge.control.WebSocketManager
import java.util.concurrent.atomic.AtomicInteger

/**
 * B-6：Agent 执行/录制零状态指示。
 *
 * 包一层 [InstructionExecutor]：执行「会实际操作手机」的指令期间，把前台保活通知
 * 正文临时换成「Agent 正在操作手机…」；示范录制（record_start）开启时标「正在录制示范」，
 * record_stop 恢复；并发指令用计数器聚合，全部结束后恢复连接状态文案。
 * 不做 overlay 悬浮窗（权限负担大），一切状态都走现有 FGS 通知通道。
 */
class AgentStatusExecutor(
    private val delegate: InstructionExecutor,
    private val contextProvider: () -> Context?,
    private val statusProvider: () -> WebSocketManager.ConnectionStatus,
) : InstructionExecutor {

    companion object {
        /**
         * 会实际操作手机的 action 集合：纯读（screenshot/observe/get_ui_tree/get_state）
         * 与一次性通知不闪通知；shell_rpc 走守护输入注入，计入。
         */
        private val AGENT_ACTIONS = setOf(
            "tap", "input_text", "swipe", "launch_app", "back", "home", "recents",
            "wait_ui", "collect_list", "run_plan", "set_brightness", "set_volume",
            "make_call", "send_sms", "shell_rpc",
        )

        fun isAgentAction(action: String): Boolean = action in AGENT_ACTIONS
    }

    private val active = AtomicInteger(0)

    @Volatile
    private var recording = false

    override suspend fun run(frame: InstructionFrame): ActionResult {
        val ctx = contextProvider()
        if (ctx == null) return delegate.run(frame)
        return when (frame.action) {
            "record_start" -> {
                val result = delegate.run(frame)
                if (result is ActionResult.Ok) {
                    recording = true
                    ConnectionService.postStatusText(ctx, R.string.notification_recording)
                }
                result
            }

            "record_stop" -> {
                val result = delegate.run(frame)
                if (result is ActionResult.Ok) {
                    recording = false
                    refreshNotice(ctx)
                }
                result
            }

            else -> {
                val agentAction = isAgentAction(frame.action)
                if (agentAction && active.getAndIncrement() == 0) refreshNotice(ctx)
                try {
                    delegate.run(frame)
                } finally {
                    if (agentAction && active.decrementAndGet() == 0) refreshNotice(ctx)
                }
            }
        }
    }

    /** 通知正文优先级：录制中 > Agent 执行中 > 连接状态。 */
    private fun refreshNotice(ctx: Context) {
        val textRes = when {
            recording -> R.string.notification_recording
            active.get() > 0 -> R.string.notification_agent_active
            else -> ConnectionService.statusTextFor(statusProvider())
        }
        ConnectionService.postStatusText(ctx, textRes)
    }
}
