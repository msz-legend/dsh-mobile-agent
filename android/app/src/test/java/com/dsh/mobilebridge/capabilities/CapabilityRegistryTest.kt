// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertSame
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.runBlocking
import org.json.JSONObject

/**
 * Task 1 TDD: Capability contract + Registry behavior.
 * Spec §2 — each capability exposes id/minSdk/requiredPermissions/riskLevel/probe/execute/fallback;
 * Registry indexes by id and rejects duplicate ids.
 * ExecContext carries the Android Context (nullable) so probe/execute stay JVM-unit-testable.
 */
class CapabilityRegistryTest {

    private fun fakeCapability(
        id: String,
        sdk: Int = 29,
        perms: List<String> = emptyList(),
        risk: RiskLevel = RiskLevel.LOW
    ) = object : Capability {
        override val id = id
        override val minSdk = sdk
        override val requiredPermissions = perms
        override val riskLevel = risk
        override fun probe(ctx: ExecContext): CapStatus = CapStatus(true)
        override suspend fun execute(p: JSONObject, ctx: ExecContext): CapResult =
            CapResult.Ok(mapOf("id" to id))
        override fun fallback(reason: String): CapResult = CapResult.Fail("unavailable", reason)
    }

    @Test
    fun `get by id returns registered capability`() {
        val reg = CapabilityRegistry()
        val cap = fakeCapability("get_ui_tree")
        reg.register(cap)
        assertSame(cap, reg.get("get_ui_tree"))
    }

    @Test
    fun `unknown id returns null`() {
        val reg = CapabilityRegistry()
        assertNull(reg.get("does_not_exist"))
    }

    @Test
    fun `duplicate id registration throws`() {
        val reg = CapabilityRegistry()
        reg.register(fakeCapability("tap"))
        try {
            reg.register(fakeCapability("tap"))
            fail("duplicate id must throw")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message!!.contains("tap"))
        }
    }

    @Test
    fun `all ids are listed`() {
        val reg = CapabilityRegistry()
        reg.register(fakeCapability("tap"))
        reg.register(fakeCapability("get_ui_tree"))
        assertEquals(setOf("tap", "get_ui_tree"), reg.ids().toSet())
    }

    @Test
    fun `execute through capability returns Ok`() = runBlocking {
        val cap = fakeCapability("get_state")
        val res = cap.execute(JSONObject(), ExecContext())
        assertTrue(res is CapResult.Ok)
        assertEquals("get_state", (res as CapResult.Ok).data["id"])
    }

    @Test
    fun `fallback carries reason`() {
        val cap = fakeCapability("screenshot")
        val res = cap.fallback("SDK too low")
        assertTrue(res is CapResult.Fail)
        assertEquals("unavailable", (res as CapResult.Fail).code)
        assertEquals("SDK too low", res.message)
    }
}
