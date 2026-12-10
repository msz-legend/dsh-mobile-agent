// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 手势数学单测：只覆盖纯计算，时间戳全部来自 durationMs 的换算，
 * 不依赖真实时钟（无 Thread.sleep）。
 */
class GestureMathTest {
    // ---- steps 边界：<=0 一帧、16ms 两帧、长滑动封顶 60 帧 ----
    @Test
    fun `steps clamps duration into 60fps bounds`() {
        assertEquals(1, GestureMath.steps(0))
        assertEquals(1, GestureMath.steps(-120))
        assertEquals(2, GestureMath.steps(1))
        assertEquals(2, GestureMath.steps(16))
        assertEquals(60, GestureMath.steps(1000))
        assertEquals(60, GestureMath.steps(2000))
    }

    // ---- lerp 端点与中点 ----
    @Test
    fun `lerp hits endpoints and midpoint`() {
        assertEquals(10.0f, GestureMath.lerp(10.0f, 20.0f, 0, 4), 0.0001f)
        assertEquals(20.0f, GestureMath.lerp(10.0f, 20.0f, 4, 4), 0.0001f)
        assertEquals(15.0f, GestureMath.lerp(10.0f, 20.0f, 2, 4), 0.0001f)
        // total=0 退化时落到终点。
        assertEquals(20.0f, GestureMath.lerp(10.0f, 20.0f, 0, 0), 0.0001f)
    }

    // ---- points 数量 = steps + 1，首尾坐标正确 ----
    @Test
    fun `points count is steps plus one with exact endpoints`() {
        val durationMs = 160
        val steps = GestureMath.steps(durationMs)
        val trace = GestureMath.points(0.0f, 0.0f, 150.0f, 250.0f, durationMs)

        assertEquals(steps + 1, trace.size)
        assertEquals(0.0f, trace.first().x, 0.0001f)
        assertEquals(0.0f, trace.first().y, 0.0001f)
        assertEquals(150.0f, trace.last().x, 0.0001f)
        assertEquals(250.0f, trace.last().y, 0.0001f)
    }

    // ---- 终点 eventTime 精确等于 durationMs（含 0 与 2000 两端） ----
    @Test
    fun `last point event time equals duration exactly`() {
        assertEquals(160L, GestureMath.points(0.0f, 0.0f, 1.0f, 1.0f, 160).last().eventTimeMillis)
        assertEquals(0L, GestureMath.points(0.0f, 0.0f, 1.0f, 1.0f, 0).last().eventTimeMillis)
        assertEquals(2000L, GestureMath.points(0.0f, 0.0f, 1.0f, 1.0f, 2000).last().eventTimeMillis)

        // duration=0 只有起终点两个采样。
        assertEquals(2, GestureMath.points(0.0f, 0.0f, 9.0f, 9.0f, 0).size)
    }

    // ---- 采样点时间戳单调不减，且首帧为 0 ----
    @Test
    fun `points event times increase monotonically`() {
        val trace = GestureMath.points(0.0f, 0.0f, 100.0f, 100.0f, 160)
        assertEquals(0L, trace.first().eventTimeMillis)
        var previous = -1L
        for (point in trace) {
            assertTrue("eventTime must not go backwards", point.eventTimeMillis >= previous)
            previous = point.eventTimeMillis
        }
    }
}
