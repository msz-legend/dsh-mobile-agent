// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import kotlin.test.*
import org.json.JSONObject

/**
 * Task 4 TDD: DeviceCapabilityProfile fields, probe-to-JSON serialization,
 * and manual override retention across re-probe (spec §3).
 */
class ProfileStoreTest {

    private fun baseProfile() = DeviceCapabilityProfile(
        brand = "HONOR", oem = "MagicOS", api = 29,
        accessibility = true, screenshot = false, writeSettings = false,
        webView = "109.0.0", keepAlive = "unknown", installedApps = listOf("com.huawei.calendar"),
        uiTreeReadable = true
    )

    @Test
    fun `profile serializes all fields for PC mirror`() {
        val data = baseProfile().toMap()
        listOf("brand", "oem", "api", "accessibility", "screenshot", "writeSettings",
            "webView", "keepAlive", "installedApps", "uiTreeReadable", "manual").forEach {
            assertTrue(data.containsKey(it), "profile must contain $it")
        }
        assertEquals("HONOR", data["brand"])
        assertEquals(29, data["api"])
    }

    @Test
    fun `manual override survives re-probe`() {
        val store = ProfileStore()
        val probed = baseProfile()
        store.save(probed)
        store.setManual("screenshot", true, "用户手动开启")
        val refreshed = probed.copy(screenshot = false, webView = "110.0.0")
        val merged = store.mergeRefresh(refreshed)
        assertTrue(merged.screenshot, "manual=true must survive re-probe")
        assertTrue("screenshot" in merged.manual)
        assertEquals("110.0.0", merged.webView, "non-manual field takes probed value")
    }

    @Test
    fun `clear manual restores probed value`() {
        val store = ProfileStore()
        store.save(baseProfile())
        store.setManual("screenshot", true, "manual")
        store.clearManual("screenshot")
        val merged = store.mergeRefresh(baseProfile().copy(screenshot = false))
        assertFalse(merged.screenshot)
        assertFalse("screenshot" in merged.manual)
    }

    @Test
    fun `empty store merge returns probe as-is`() {
        val store = ProfileStore()
        val probed = baseProfile()
        val merged = store.mergeRefresh(probed)
        assertEquals(probed, merged)
    }

    @Test
    fun `probe status marks unavailable with reason`() {
        val st = ProbeResult(mapOf("screenshot" to CapStatus(false, "API<30")))
        assertFalse(st.statuses["screenshot"]!!.available)
        assertEquals("API<30", st.statuses["screenshot"]!!.reason)
    }

    @Test
    fun `wire fields carry collection types for PC validator`() {
        // Regression: PC lib/phone-profile.js validate() requires installedApps/manual
        // to be string[] and reasons to be an object. toMap() is the wire single-source;
        // toJson() wraps List/Map into JSONArray/JSONObject by runtime type.
        val p = baseProfile().copy(
            manual = setOf("screenshot"), reasons = mapOf("screenshot" to "API<30")
        )
        val data = p.toMap()
        assertTrue(data["installedApps"] is List<*>)
        assertTrue((data["installedApps"] as List<*>).all { it is String })
        assertTrue(data["manual"] is List<*>)
        assertTrue((data["manual"] as List<*>).all { it is String })
        assertTrue(data["reasons"] is Map<*, *>)
        assertTrue((data["reasons"] as Map<*, *>).values.all { it is String })
    }
}
