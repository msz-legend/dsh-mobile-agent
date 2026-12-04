// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import com.dsh.mobilebridge.control.ActionResult
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import org.json.JSONObject

/** Result JSON must defer to the 0x01 binary frame for both screenshot and observe. */
class InstructionExecutorResultTest {

    private fun okResult() = ActionResult.Ok(mapOf(
        "tree" to JSONObject().apply { put("class", "android.widget.FrameLayout") },
        "truncated" to false,
        "nodeCount" to 1,
        "instructionId" to "ins-1",
        "imageBase64" to "SECRET_BASE64",
        "width" to 720,
        "height" to 1280,
        "format" to "JPEG"
    ))

    @Test
    fun `observe result strips base64 and marks screenshotFollows`() {
        val data = prepareResultData("observe", okResult())!!
        assertTrue(data.getBoolean("screenshotFollows"))
        assertFalse(data.has("imageBase64"))
        assertEquals("ins-1", data.getString("instructionId"))
        assertEquals(720, data.getInt("width"))
        assertEquals(1280, data.getInt("height"))
        assertEquals("JPEG", data.getString("format"))
        assertEquals(false, data.getBoolean("truncated"))
        assertEquals(1, data.getInt("nodeCount"))
        assertTrue(data.getJSONObject("tree").getString("class").isNotEmpty())
    }

    @Test
    fun `screenshot result still strips base64 and marks screenshotFollows`() {
        val data = prepareResultData("screenshot", okResult())!!
        assertTrue(data.getBoolean("screenshotFollows"))
        assertFalse(data.has("imageBase64"))
    }

    @Test
    fun `binary screenshot bytes are stripped from result JSON`() {
        val result = ActionResult.Ok(mapOf(
            "instructionId" to "ins-1",
            "imageBytes" to byteArrayOf(1, 2, 3),
            "width" to 720,
            "height" to 1280,
            "format" to "JPEG"
        ))
        val data = prepareResultData("screenshot", result)!!
        assertTrue(data.getBoolean("screenshotFollows"))
        assertFalse(data.has("imageBytes"))
        assertEquals(720, data.getInt("width"))
        assertEquals("ins-1", data.getString("instructionId"))
    }

    @Test
    fun `other actions keep imageBase64 and do not mark binary frame`() {
        val data = prepareResultData("get_ui_tree", okResult())!!
        assertFalse(data.has("screenshotFollows"))
        assertEquals("SECRET_BASE64", data.getString("imageBase64"))
    }
}
