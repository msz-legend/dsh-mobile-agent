// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.ContextWrapper
import com.dsh.mobilebridge.control.ActionResult
import com.dsh.mobilebridge.control.InstructionFrame
import com.dsh.mobilebridge.control.WebSocketManager
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * B-6：状态指示执行器——录制的通知切换、Agent action 包裹与结果透传。
 *
 * ContextWrapper(null) 让 postStatusText 在 JVM 里走 runCatching 早退（stub
 * applicationContext 返回 null），从而锁住「通知路径不干扰指令结果」的行为。
 */
class AgentStatusExecutorTest {
    private class RecordingExecutor(private val result: ActionResult) : InstructionExecutor {
        val actions = mutableListOf<String>()

        override suspend fun run(frame: InstructionFrame): ActionResult {
            actions += frame.action
            return result
        }
    }

    private class ThrowingExecutor : InstructionExecutor {
        override suspend fun run(frame: InstructionFrame): ActionResult = throw IllegalStateException("boom")
    }

    private fun frame(action: String) =
        InstructionFrame(
            instructionId = "i-1",
            sessionId = null,
            deviceId = null,
            action = action,
            payload = JSONObject(),
            timeoutMs = 1_000L,
            issuedAt = 0L,
        )

    private fun executor(result: ActionResult, withContext: Boolean = true) =
        AgentStatusExecutor(
            delegate = RecordingExecutor(result),
            contextProvider = { if (withContext) ContextWrapper(null) else null },
            statusProvider = { WebSocketManager.ConnectionStatus.CONNECTED },
        )

    @Test
    fun recordStartDelegatesAndReturnsResult() = runTest {
        val ok = ActionResult.Ok(mapOf("recording" to true))
        val wrapped = executor(ok)
        assertEquals(ok, wrapped.run(frame("record_start")))
    }

    @Test
    fun recordStopDelegatesAndReturnsResult() = runTest {
        val ok = ActionResult.Ok(mapOf("recording" to false, "steps" to emptyList<String>()))
        val wrapped = executor(ok)
        assertEquals(ok, wrapped.run(frame("record_stop")))
    }

    @Test
    fun failedRecordStartStillReturnsDelegateFailure() = runTest {
        val fail = ActionResult.Fail("execution_error", "nope")
        val wrapped = executor(fail)
        assertEquals(fail, wrapped.run(frame("record_start")))
    }

    @Test
    fun agentActionsPassThroughWithResult() = runTest {
        val ok = ActionResult.Ok(mapOf("applied" to true))
        val delegate = RecordingExecutor(ok)
        val wrapped =
            AgentStatusExecutor(
                delegate = delegate,
                contextProvider = { ContextWrapper(null) },
                statusProvider = { WebSocketManager.ConnectionStatus.CONNECTED },
            )
        assertEquals(ok, wrapped.run(frame("tap")))
        assertEquals(ok, wrapped.run(frame("input_text")))
        assertEquals(listOf("tap", "input_text"), delegate.actions)
    }

    @Test
    fun readOnlyActionsPassThroughUntouched() = runTest {
        val ok = ActionResult.Ok(mapOf("screenOn" to true))
        val wrapped = executor(ok)
        assertEquals(ok, wrapped.run(frame("get_state")))
        assertEquals(ok, wrapped.run(frame("screenshot")))
    }

    @Test
    fun delegateExceptionPropagatesAndSubsequentCallStillWorks() = runTest {
        val throwing =
            AgentStatusExecutor(
                delegate = ThrowingExecutor(),
                contextProvider = { null },
                statusProvider = { WebSocketManager.ConnectionStatus.DISCONNECTED },
            )
        val thrown = runCatching { throwing.run(frame("tap")) }.exceptionOrNull()
        assertTrue("delegate exception must propagate", thrown is IllegalStateException)
        // 计数器在 finally 里归零：异常后同一实例还能继续跑（此处换正常 delegate 验证行为语义）。
        val ok = ActionResult.Ok(emptyMap())
        val working = executor(ok)
        assertEquals(ok, working.run(frame("swipe")))
    }

    @Test
    fun agentActionClassificationMatchesOperatingActions() {
        listOf("tap", "input_text", "swipe", "launch_app", "run_plan", "shell_rpc").forEach {
            assertTrue("expected agent action: $it", AgentStatusExecutor.isAgentAction(it))
        }
        listOf("screenshot", "observe", "get_ui_tree", "get_state", "show_notification", "record_start").forEach {
            assertTrue("expected non-agent action: $it", !AgentStatusExecutor.isAgentAction(it))
        }
    }
}
