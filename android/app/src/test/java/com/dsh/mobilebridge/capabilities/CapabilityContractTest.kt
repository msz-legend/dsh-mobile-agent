// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.test.assertFalse
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import com.dsh.mobilebridge.capabilities.actions.*

/**
 * Task 3 TDD: atomic capabilities carry correct riskLevel, read-only probe gates,
 * and honest fallback. Spec §2/§4 — HIGH (side-effecting) vs LOW (read/navigation).
 */
class CapabilityContractTest {

    private val ctxNoService = ExecContext(deviceSdk = 35)

    private fun catalog() = com.dsh.mobilebridge.capabilities.CapabilityCatalog.create()

    @Test
    fun `risk grading matches spec`() {
        val c = catalog()
        val high = setOf("tap", "input_text", "swipe", "make_call", "send_sms", "set_brightness", "set_volume", "collect_list")
        val low = setOf("get_ui_tree", "get_state", "wait_ui", "screenshot", "observe", "back", "home", "recents", "launch_app")
        high.forEach { assertEquals(RiskLevel.HIGH, c.get(it)?.riskLevel, "$it must be HIGH") }
        low.forEach { assertEquals(RiskLevel.LOW, c.get(it)?.riskLevel, "$it must be LOW") }
    }

    @Test
    fun `catalog registers all 17 action ids`() {
        val c = catalog()
        val expected = setOf(
            "tap", "input_text", "swipe", "launch_app", "back", "home", "recents",
            "wait_ui", "get_ui_tree", "screenshot", "observe", "get_state",
            "set_brightness", "set_volume", "make_call", "send_sms", "collect_list"
        )
        assertEquals(expected, c.ids().toSet())
        assertTrue(CapabilityMapping.isKnown("observe"))
        assertEquals("observe", CapabilityMapping.toCapabilityId("observe"))
    }

    @Test
    fun `observe is service dependent and LOW`() {
        val c = catalog()
        assertEquals(RiskLevel.LOW, c.get("observe")?.riskLevel)
        assertFalse(c.get("observe")!!.probe(ctxNoService).available)
    }

    @Test
    fun `screenshot probe unavailable on API 29 with reason`() {
        val cap = ScreenshotCapability()
        val st = cap.probe(ExecContext(deviceSdk = 29))
        assertFalse(st.available)
        assertTrue(st.reason.contains("Android 11") || st.reason.contains("API 30"))
    }

    @Test
    fun `service capability probe unavailable without service`() {
        val cap = GetUiTreeCapability()
        val st = cap.probe(ctxNoService)
        assertFalse(st.available)
        assertTrue(st.reason.isNotEmpty())
    }

    @Test
    fun `fallback is a structured unavailable failure`() = runBlocking {
        val cap = GetUiTreeCapability()
        val res = cap.fallback("no service")
        assertTrue(res is CapResult.Fail)
        assertEquals("unavailable", res.code)
        assertEquals("no service", res.message)
    }

    @Test
    fun `execute degrades when precheck fails`() = runBlocking {
        val cap = GetUiTreeCapability()
        val res = cap.execute(JSONObject(), ctxNoService)
        assertTrue(res is CapResult.Fail)
        assertEquals("unavailable", (res as CapResult.Fail).code)
    }

    @Test
    fun `get_state execute works without service`() = runBlocking {
        val cap = GetStateCapability()
        val res = cap.execute(JSONObject(), ctxNoService)
        assertTrue(res is CapResult.Ok)
        assertEquals(false, (res as CapResult.Ok).data["accessibilityOn"])
    }

    @Test
    fun `invalid payloads are rejected before execution`() = runBlocking {
        val cases = listOf(
            InputTextCapability() to JSONObject(),                       // missing text
            SwipeCapability() to JSONObject(),                           // missing coords
            LaunchAppCapability() to JSONObject(),                       // missing package
            MakeCallCapability() to JSONObject(),                        // missing number
            SendSmsCapability() to JSONObject(),                          // missing number
            CollectListCapability() to JSONObject(),                      // missing fields
        )
        cases.forEach { (cap, args) ->
            val res = cap.execute(args, ctxNoService)
            assertTrue(res is CapResult.Fail, "${cap.id} must reject invalid payload")
            assertEquals("invalid_payload", (res as CapResult.Fail).code)
        }
    }

    @Test
    fun `probe never returns a blank reason when unavailable`() {
        catalog().all().forEach { cap ->
            val st = cap.probe(ctxNoService)
            if (!st.available) assertTrue(st.reason.isNotBlank(), "${cap.id} unavailable needs a reason")
        }
    }
}
