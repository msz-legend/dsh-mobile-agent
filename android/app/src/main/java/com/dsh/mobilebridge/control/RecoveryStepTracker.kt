// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

/**
 * 兜底页四步软恢复的真实进度跟踪（B-12）。
 *
 * 每一步只在对应恢复动作的**真实完成回调**里打勾；超过各自 deadline 仍未完成的
 * 步骤渲染为失败文案，而不是按固定时间表「假装成功」。纯 Kotlin、时钟注入，便于 JVM 单测。
 *
 * 状态：0 = 进行中，1 = 完成，2 = 失败。线程安全（所有方法 @Synchronized），
 * 因为完成信号可能来自 WS 状态回调、WebView 回调与会话刷新协程等不同线程。
 */
class RecoveryStepTracker(
    val labels: List<String>,
    private val stepTimeoutMs: Long,
    private val nowMs: () -> Long,
    private val startedAtMs: Long = nowMs(),
) {
    private val states = IntArray(labels.size)

    /** 打勾 / 记失败；重复信号与越界下标一律忽略。 */
    @Synchronized
    fun markCompleted(index: Int, success: Boolean = true) {
        if (index !in states.indices) return
        if (states[index] == STATE_PENDING) {
            states[index] = if (success) STATE_DONE else STATE_FAILED
        }
    }

    @Synchronized
    fun markFailed(index: Int) = markCompleted(index, false)

    /** 有效状态：进行中但已过 deadline 的步骤按「失败」呈现。 */
    @Synchronized
    fun effectiveState(index: Int): Int {
        if (index !in states.indices) return STATE_FAILED
        if (states[index] == STATE_PENDING && nowMs() >= deadlineOf(index)) return STATE_FAILED
        return states[index]
    }

    @Synchronized
    fun allDone(): Boolean = (states.indices).all { effectiveState(it) == STATE_DONE }

    /** 全部步骤已定（完成/失败/超时）：恢复轮询可以收尾。 */
    @Synchronized
    fun isSettled(): Boolean = (states.indices).all { effectiveState(it) != STATE_PENDING }

    /** 每行渲染：✓ 完成 / ✗ 失败（带说明）/ … 进行中。 */
    @Synchronized
    fun render(failedNote: String): List<String> =
        labels.mapIndexed { i, label ->
            when (effectiveState(i)) {
                STATE_DONE -> "✓ $label"
                STATE_FAILED -> "✗ $label（$failedNote）"
                else -> "… $label"
            }
        }

    private fun deadlineOf(index: Int): Long = startedAtMs + (index + 1) * stepTimeoutMs

    companion object {
        const val STATE_PENDING = 0
        const val STATE_DONE = 1
        const val STATE_FAILED = 2
    }
}
