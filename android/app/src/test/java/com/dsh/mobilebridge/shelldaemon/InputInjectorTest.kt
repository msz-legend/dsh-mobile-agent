// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * InputInjector 单测：fake [InputBackend] 记录逐帧注入序列，固定 clock 提供时间戳，
 * 因此所有时间相关断言都精确可重复（不需要 Thread.sleep）。
 */
class InputInjectorTest {
    /** 一次 motion 注入的完整快照。 */
    private data class MotionRecord(
        val displayId: Int,
        val action: Int,
        val x: Float,
        val y: Float,
        val downTime: Long,
        val eventTime: Long,
    )

    /** 记录调用并可按索引注入失败的 fake 后端。 */
    private class FakeInputBackend : InputBackend {
        val motions = mutableListOf<MotionRecord>()
        val keys = mutableListOf<Triple<Int, Int, Int>>()

        /** 第几次 motion 调用失败（0-based），-1 表示全部成功。 */
        var failMotionAt = -1
        var failKey = false

        override fun injectMotion(
            displayId: Int,
            action: Int,
            x: Float,
            y: Float,
            downTimeMillis: Long,
            eventTimeMillis: Long,
        ): Boolean {
            val index = motions.size
            motions.add(MotionRecord(displayId, action, x, y, downTimeMillis, eventTimeMillis))
            return index != failMotionAt
        }

        override fun injectKey(
            displayId: Int,
            keyCode: Int,
            metaState: Int,
        ): Boolean {
            keys.add(Triple(displayId, keyCode, metaState))
            return !failKey
        }

        override fun typeViaKeyCharacterMap(
            displayId: Int,
            text: String,
        ): Boolean = false

        override fun typeViaClipboard(
            displayId: Int,
            text: String,
        ): Boolean = false

        override fun typeViaPerCharKeyEvents(
            displayId: Int,
            text: String,
        ): Int = 0
    }

    /** jsonObj 返回的是 Obj；测试里解包后才能读字段。 */
  private fun asObj(value: JsonValue): JsonValue.Obj = value as JsonValue.Obj

  private fun expectRpcException(block: () -> Unit): RpcException {
        try {
            block()
        } catch (error: RpcException) {
            return error
        }
        fail("expected RpcException")
        throw AssertionError("unreachable")
    }

    // ---- tap：down + up 两次注入，坐标与时间戳来自注入的 clock ----
    @Test
    fun `tap injects down then up with clock timestamp`() {
        val backend = FakeInputBackend()
        val injector = InputInjector(backend) { 1234567L }

        val result = injector.tap(7, 100.0f, 200.0f)

        assertEquals(2, backend.motions.size)
        val down = backend.motions[0]
        val up = backend.motions[1]
        assertEquals(InputInjector.ACTION_DOWN, down.action)
        assertEquals(InputInjector.ACTION_UP, up.action)
        assertEquals(7, down.displayId)
        assertEquals(7, up.displayId)
        assertEquals(100.0f, down.x, 0.0001f)
        assertEquals(200.0f, down.y, 0.0001f)
        assertEquals(100.0f, up.x, 0.0001f)
        assertEquals(200.0f, up.y, 0.0001f)
        // tap 为零时长手势：downTime == eventTime，且两次注入共用 clock 的同一毫秒。
        assertEquals(1234567L, down.downTime)
        assertEquals(1234567L, down.eventTime)
        assertEquals(1234567L, up.downTime)
        assertEquals(1234567L, up.eventTime)
        assertTrue(asObj(result).bool("ok") == true)
        assertEquals(7, asObj(result).int("displayId"))
    }

    // ---- tap 注入失败（down 或 up）→ DISPLAY_ERROR ----
    @Test
    fun `tap failure throws display error`() {
        val backend = FakeInputBackend().apply { failMotionAt = 0 }
        val injector = InputInjector(backend) { 42L }

        val error = expectRpcException { injector.tap(1, 10.0f, 10.0f) }
        assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
        assertEquals("display_error", error.name)
        assertEquals("inject failed at down/up", error.message)

        // up 段失败同样翻成 DISPLAY_ERROR。
        val upFailure = FakeInputBackend().apply { failMotionAt = 1 }
        val upError = expectRpcException { InputInjector(upFailure) { 42L }.tap(1, 10.0f, 10.0f) }
        assertEquals(RpcErrors.DISPLAY_ERROR, upError.code)
        assertEquals(2, upFailure.motions.size)
    }

    // ---- swipe：帧序列单调递增，最后一帧 UP 精确落在终点 ----
    @Test
    fun `swipe emits monotonic frames ending at target`() {
        val backend = FakeInputBackend()
        val injector = InputInjector(backend) { 5000L }
        val durationMs = 160

        val result = injector.swipe(3, 0.0f, 0.0f, 150.0f, 250.0f, durationMs)

        val steps = GestureMath.steps(durationMs)
        // DOWN + (steps-1) 个 MOVE + UP = steps + 1 次注入。
        assertEquals(steps + 1, backend.motions.size)

        val first = backend.motions.first()
        val last = backend.motions.last()
        assertEquals(InputInjector.ACTION_DOWN, first.action)
        assertEquals(InputInjector.ACTION_UP, last.action)
        assertEquals(0.0f, first.x, 0.0001f)
        assertEquals(0.0f, first.y, 0.0001f)
        assertEquals(150.0f, last.x, 0.0001f)
        assertEquals(250.0f, last.y, 0.0001f)

        var previousEventTime = -1L
        for (record in backend.motions) {
            assertEquals(5000L, record.downTime)
            assertTrue("eventTime must be monotonic", record.eventTime > previousEventTime)
            previousEventTime = record.eventTime
        }
        assertEquals(5000L + durationMs, last.eventTime)

        // 除首尾外全是 MOVE。
        for (record in backend.motions.subList(1, backend.motions.size - 1)) {
            assertEquals(InputInjector.ACTION_MOVE, record.action)
        }

        assertTrue(asObj(result).bool("ok") == true)
        assertEquals(steps, asObj(result).int("steps"))
        assertEquals(3, asObj(result).int("displayId"))
    }

    // ---- durationMs 越界 → INVALID_PARAMS，且不触碰后端 ----
    @Test
    fun `swipe rejects out of range duration`() {
        val backend = FakeInputBackend()
        val injector = InputInjector(backend) { 1L }

        assertEquals(
            RpcErrors.INVALID_PARAMS,
            expectRpcException { injector.swipe(0, 0.0f, 0.0f, 1.0f, 1.0f, 2001) }.code,
        )
        assertEquals(
            RpcErrors.INVALID_PARAMS,
            expectRpcException { injector.swipe(0, 0.0f, 0.0f, 1.0f, 1.0f, -1) }.code,
        )
        assertTrue("invalid params must not inject", backend.motions.isEmpty())
    }

    // ---- pressKey 成功路径：metaState 默认 0 ----
    @Test
    fun `press key success returns key code`() {
        val backend = FakeInputBackend()
        val injector = InputInjector(backend) { 1L }

        val result = injector.pressKey(5, 4)

        assertEquals(1, backend.keys.size)
        assertEquals(Triple(5, 4, 0), backend.keys.first())
        assertTrue(asObj(result).bool("ok") == true)
        assertEquals(4, asObj(result).int("keyCode"))
    }

    // ---- pressKey 失败路径 → DISPLAY_ERROR ----
    @Test
    fun `press key failure throws display error`() {
        val backend = FakeInputBackend().apply { failKey = true }
        val injector = InputInjector(backend) { 1L }

        val error = expectRpcException { injector.pressKey(5, 4) }
        assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
        assertEquals("display_error", error.name)
    }

    // ---- 返回值 JSON 里带 displayId ----
    @Test
    fun `tap result json contains display id`() {
        val injector = InputInjector(FakeInputBackend()) { 900L }
        val result = injector.tap(7, 1.0f, 2.0f)
        val json = MiniJson.stringify(result)
        assertTrue(json.contains("\"displayId\":7"))
        assertTrue(json.contains("\"ok\":true"))
    }

    // ---- durationMs=0 的 swipe 只发 DOWN + UP，时间戳相同 ----
    @Test
    fun `zero duration swipe emits down and up only`() {
        val backend = FakeInputBackend()
        val injector = InputInjector(backend) { 77L }

        injector.swipe(2, 5.0f, 6.0f, 7.0f, 8.0f, 0)

        assertEquals(2, backend.motions.size)
        assertEquals(InputInjector.ACTION_DOWN, backend.motions[0].action)
        assertEquals(InputInjector.ACTION_UP, backend.motions[1].action)
        assertEquals(77L, backend.motions[0].eventTime)
        assertEquals(77L, backend.motions[1].eventTime)
        assertEquals(7.0f, backend.motions[1].x, 0.0001f)
        assertEquals(8.0f, backend.motions[1].y, 0.0001f)
    }
}
