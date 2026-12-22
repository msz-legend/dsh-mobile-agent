// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** B-12：软恢复步骤跟踪——真实完成回调打勾、超时渲染失败文案、重复信号忽略。 */
class RecoveryStepTrackerTest {
    private var clock = 0L

    private fun tracker(vararg labels: String, timeout: Long = 100L): RecoveryStepTracker =
        RecoveryStepTracker(labels.toList(), timeout, { clock }, clock)

    @Test
    fun initialRenderShowsAllStepsPending() {
        val lines = tracker("校验通道", "重连连接", "重载页面", "同步会话").render("未完成")
        assertEquals(listOf("… 校验通道", "… 重连连接", "… 重载页面", "… 同步会话"), lines)
        assertTrue(lines.none { it.startsWith("✓") || it.startsWith("✗") })
    }

    @Test
    fun completedStepsRenderCheckAndFailedStepsRenderNote() {
        val t = tracker("a", "b")
        t.markCompleted(0)
        t.markFailed(1)
        assertEquals(listOf("✓ a", "✗ b（未完成）"), t.render("未完成"))
    }

    @Test
    fun repeatedAndConflictingSignalsAreIgnored() {
        val t = tracker("a", "b")
        t.markCompleted(0)
        t.markFailed(0) // 后到的失败信号不推翻已打勾
        t.markFailed(1)
        t.markCompleted(1) // 后到的完成信号不推翻已失败
        assertEquals(listOf("✓ a", "✗ b（未完成）"), t.render("未完成"))
    }

    @Test
    fun outOfBoundsMarksAreIgnored() {
        val t = tracker("a")
        t.markCompleted(5)
        t.markFailed(-1)
        assertEquals(RecoveryStepTracker.STATE_PENDING, t.effectiveState(0))
    }

    @Test
    fun pendingStepsPastDeadlineRenderAsFailed() {
        val t = tracker("a", "b")
        t.markCompleted(0)
        clock = 250L // 第 2 步 deadline = start + 2*100 已过
        assertEquals(RecoveryStepTracker.STATE_DONE, t.effectiveState(0))
        assertEquals(RecoveryStepTracker.STATE_FAILED, t.effectiveState(1))
        assertEquals(listOf("✓ a", "✗ b（未完成）"), t.render("未完成"))
    }

    @Test
    fun deadlinesAreStaggeredPerStep() {
        val t = tracker("a", "b")
        clock = 100L // 恰好第 1 步 deadline，第 2 步还未到
        assertEquals(RecoveryStepTracker.STATE_FAILED, t.effectiveState(0))
        assertEquals(RecoveryStepTracker.STATE_PENDING, t.effectiveState(1))
    }

    @Test
    fun settledOnlyWhenNoPendingStepRemains() {
        val t = tracker("a", "b")
        assertFalse(t.isSettled())
        t.markCompleted(0)
        assertFalse(t.isSettled())
        t.markCompleted(1)
        assertTrue(t.isSettled())
    }

    @Test
    fun allDoneRequiresEveryStepDoneNotJustSettled() {
        val t = tracker("a", "b")
        t.markCompleted(0)
        t.markFailed(1)
        assertTrue(t.isSettled())
        assertFalse(t.allDone())
    }
}
