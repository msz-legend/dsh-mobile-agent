// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 冷启动埋点契约：只记名字 + 单调时钟，时间线相对第一条埋点；环形裁剪不无限增长。
 * Android 的 SystemClock 在 JVM 单测里恒为 0，所以这里注入可推进的假时钟。
 */
class StartupInstrumentTest {

    private var fakeNow = 1_000L

    private fun installClock() {
        fakeNow = 1_000L
        StartupInstrument.setClockForTest { fakeNow }
    }

    @After
    fun tearDown() {
        StartupInstrument.setClockForTest(null)
        StartupInstrument.clear()
    }

    @Test
    fun `snapshot is relative to the first mark`() {
        installClock()
        StartupInstrument.mark("app.onCreate.start")
        fakeNow += 120L
        StartupInstrument.mark("activity.onCreate.start")
        fakeNow += 380L
        StartupInstrument.mark("webview.firstCommitVisible")

        val text = StartupInstrument.snapshot()
        assertTrue(text.startsWith("app.onCreate.start +0ms"))
        assertTrue(text.contains("activity.onCreate.start +120ms"))
        assertTrue(text.contains("webview.firstCommitVisible +500ms"))
    }

    @Test
    fun `duration and since use the recorded marks`() {
        installClock()
        StartupInstrument.mark("a")
        fakeNow += 250L
        StartupInstrument.mark("b")

        assertEquals(250L, StartupInstrument.duration("a", "b"))
        assertNull(StartupInstrument.duration("a", "missing"))
        assertEquals(250L, StartupInstrument.since("a"))
        assertNull(StartupInstrument.since("missing"))
    }

    @Test
    fun `markOnce records a name only once`() {
        installClock()
        StartupInstrument.markOnce("webview.firstCommitVisible")
        fakeNow += 10L
        StartupInstrument.markOnce("webview.firstCommitVisible")

        val occurrences = StartupInstrument.snapshot().split("webview.firstCommitVisible").size - 1
        assertEquals(1, occurrences)
    }

    @Test
    fun `marks are capped so long runs stay bounded`() {
        installClock()
        repeat(StartupInstrument.MAX_MARKS + 40) { index ->
            fakeNow += 1L
            StartupInstrument.mark("m$index")
        }
        val text = StartupInstrument.snapshot()
        assertEquals(StartupInstrument.MAX_MARKS, text.split(" | ").size)
        // 最旧的已被丢掉，最新的还在。
        assertFalse(text.contains("m0 "))
        assertTrue(text.contains("m${StartupInstrument.MAX_MARKS + 39}"))
    }

    @Test
    fun `empty instrument reports no marks`() {
        installClock()
        assertEquals("(no marks)", StartupInstrument.snapshot())
    }

    @Test
    fun `session jump instrumentation is observable`() {
        installClock()
        StartupInstrument.mark("app.onCreate.start")
        fakeNow += 900L
        StartupInstrument.sessionJumpRequested("session-abc", "native-first-frame")
        fakeNow += 100L
        StartupInstrument.sessionJumpResult(true, "js-reload")

        val text = StartupInstrument.snapshot()
        assertTrue(text.contains("sessionJump.requested[native-first-frame]"))
        assertTrue(text.contains("sessionJump.result[js-reload]=true"))
        assertNotNull(StartupInstrument.duration("app.onCreate.start", "sessionJump.result[js-reload]=true"))
    }
}
