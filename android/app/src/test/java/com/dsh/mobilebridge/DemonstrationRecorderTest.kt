// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** 录制式示范：把无障碍事件流转成可复用 steps（纯 Kotlin，C2 敏感不采集）。 */
class DemonstrationRecorderTest {

    private fun click(cls: String, rid: String, text: String, pkg: String) =
        RecordedEvent(TYPE_VIEW_CLICKED, cls, rid, text, pkg)

    @Test
    fun `DR1 start stop lifecycle`() {
        DemonstrationRecorder.reset()
        assertFalse(DemonstrationRecorder.isRecording())
        DemonstrationRecorder.start()
        assertTrue(DemonstrationRecorder.isRecording())
        val steps = DemonstrationRecorder.stop()
        assertEquals(0, steps.size)
        assertFalse(DemonstrationRecorder.isRecording())
    }

    @Test
    fun `DR2 click event becomes tap step with selector`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.start()
        DemonstrationRecorder.onEvent(click("android.widget.Button", "com.app.market:id/search", "搜索", "com.huawei.appmarket"))
        val steps = DemonstrationRecorder.stop()
        assertEquals(1, steps.size)
        assertEquals("tap", steps[0]["cap"])
        @Suppress("UNCHECKED_CAST")
        val args = steps[0]["args"] as Map<String, Any?>
        @Suppress("UNCHECKED_CAST")
        val sel = args["selector"] as Map<String, Any?>
        assertEquals("resourceId", sel["by"])
        assertEquals("com.app.market:id/search", sel["value"])
    }

    @Test
    fun `DR3 text changed becomes input_text step`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.start()
        DemonstrationRecorder.onEvent(RecordedEvent(TYPE_TEXT_CHANGED, "android.widget.EditText", "com.app.market:id/q", "水杯", "com.huawei.appmarket"))
        val steps = DemonstrationRecorder.stop()
        assertEquals(1, steps.size)
        assertEquals("input_text", steps[0]["cap"])
        @Suppress("UNCHECKED_CAST")
        val args = steps[0]["args"] as Map<String, Any?>
        assertEquals("水杯", args["text"])
    }

    @Test
    fun `DR4 C2 sensitive package and text are not recorded`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.start()
        DemonstrationRecorder.onEvent(click("android.widget.Button", "com.tencent.mm:id/send", "发送", "com.tencent.mm"))
        DemonstrationRecorder.onEvent(RecordedEvent(TYPE_TEXT_CHANGED, "android.widget.EditText", "id/pwd", "密码123", "com.huawei.appmarket"))
        val steps = DemonstrationRecorder.stop()
        assertEquals(0, steps.size)
    }

    @Test
    fun `DR5 events outside recording ignored, no selector falls back to text then class`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.onEvent(click("android.widget.Button", "id/x", "X", "com.huawei.appmarket"))
        DemonstrationRecorder.start()
        DemonstrationRecorder.onEvent(click("android.widget.TextView", "", "搜索", "com.huawei.appmarket"))
        val steps = DemonstrationRecorder.stop()
        assertEquals(1, steps.size)
        @Suppress("UNCHECKED_CAST")
        val sel = (steps[0]["args"] as Map<String, Any?>)["selector"] as Map<String, Any?>
        assertEquals("text", sel["by"])
        assertEquals("搜索", sel["value"])
    }

    @Test
    fun `DR6 gesture becomes swipe step and empty package is not C2 blocked`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.start()
        DemonstrationRecorder.recordGesture(10f, 20f, 30f, 40f, 300L, null)
        val steps = DemonstrationRecorder.stop()
        assertEquals(1, steps.size)
        assertEquals("swipe", steps[0]["cap"])
        @Suppress("UNCHECKED_CAST")
        val args = steps[0]["args"] as Map<String, Any?>
        assertEquals(10f, args["fromX"] as Float)
        assertEquals(20f, args["fromY"] as Float)
        assertEquals(30f, args["toX"] as Float)
        assertEquals(40f, args["toY"] as Float)
        assertEquals(300L, args["durationMs"] as Long)
    }

    @Test
    fun `DR7 gesture outside recording or from sensitive package is ignored`() {
        DemonstrationRecorder.reset()
        DemonstrationRecorder.recordGesture(0f, 0f, 1f, 1f, 100L, null)
        DemonstrationRecorder.start()
        DemonstrationRecorder.recordGesture(0f, 0f, 1f, 1f, 100L, "com.tencent.mm")
        assertEquals(0, DemonstrationRecorder.stop().size)
    }
}
