// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import kotlin.test.*
import kotlinx.coroutines.test.runTest

/**
 * Task 7 TDD: phone-side PlanRouter (spec §5). Re-validates the plan locally
 * (never trusts PC grouping), executes steps in order, honours on_failure,
 * and never lets a script alter riskLevel.
 */
class PlanRouterTest {

    private fun ctx() = ExecContext(androidContext = null, service = null, deviceSdk = 35)

    private fun cap(id: String, executed: MutableList<String>, fail: Boolean = false) = object : Capability {
        override val id = id
        override val minSdk = 21
        override val requiredPermissions = emptyList<String>()
        override val riskLevel = RiskLevel.LOW
        override fun probe(c: ExecContext) = CapStatus(true)
        override suspend fun execute(p: org.json.JSONObject, c: ExecContext): CapResult {
            executed.add(id)
            return if (fail) CapResult.Fail("node_not_found", "nope") else CapResult.Ok(mapOf("id" to id))
        }
        override fun fallback(reason: String) = CapResult.Fail("unavailable", reason)
    }

    private fun registry(vararg caps: Capability) = CapabilityRegistry().apply { caps.forEach { register(it) } }

    @Test
    fun `router executes steps in order and returns results`() = runTest {
        val executed = mutableListOf<String>()
        val reg = registry(cap("launch_app", executed), cap("get_state", executed), cap("back", executed))
        val plan = PlanModel(listOf(PlanStep("launch_app", emptyMap()), PlanStep("get_state", emptyMap())))
        val result = PlanRouter(reg).run(plan, ctx())
        assertTrue(result is PlanResult.Ok)
        assertEquals(listOf("launch_app", "get_state"), executed)
        assertEquals(2, result.results.size)
    }

    @Test
    fun `router rejects unknown cap before executing anything`() = runTest {
        val executed = mutableListOf<String>()
        val reg = registry(cap("get_state", executed))
        val plan = PlanModel(listOf(PlanStep("get_state", emptyMap()), PlanStep("ghost_cap", emptyMap())))
        val result = PlanRouter(reg).run(plan, ctx())
        assertTrue(result is PlanResult.Fail)
        assertEquals("unknown_cap", result.code)
        assertTrue(executed.isEmpty(), "must validate all steps before executing any")
    }

    @Test
    fun `router rejects control-flow spoof field in args`() = runTest {
        val reg = registry(cap("tap", mutableListOf()))
        val plan = PlanModel(listOf(PlanStep("tap", mapOf("riskLevel" to "LOW", "bypass" to true))))
        val result = PlanRouter(reg).run(plan, ctx())
        assertTrue(result is PlanResult.Fail)
        assertEquals("invalid_plan", result.code)
    }

    @Test
    fun `router honours stop_and_report on step failure`() = runTest {
        val executed = mutableListOf<String>()
        val reg = registry(cap("a", executed, fail = true), cap("b", executed))
        val plan = PlanModel(listOf(PlanStep("a", emptyMap()), PlanStep("b", emptyMap())))
        val result = PlanRouter(reg).run(plan, ctx())
        assertTrue(result is PlanResult.Fail)
        assertEquals(listOf("a"), executed, "must stop after first failure")
    }

    @Test
    fun `router honours continue on step failure`() = runTest {
        val executed = mutableListOf<String>()
        val reg = registry(cap("a", executed, fail = true), cap("b", executed))
        val plan = PlanModel(
            listOf(PlanStep("a", emptyMap()), PlanStep("b", emptyMap())),
            onFailure = "continue"
        )
        val result = PlanRouter(reg).run(plan, ctx())
        assertTrue(result is PlanResult.Ok)
        assertEquals(listOf("a", "b"), executed)
        assertEquals(1, result.results.count { it is CapResult.Fail })
    }

    @Test
    fun `router rejects over-limit steps`() = runTest {
        val reg = registry()
        val steps = (0..100).map { PlanStep("x", emptyMap()) }
        val result = PlanRouter(reg).run(PlanModel(steps, maxSteps = 32), ctx())
        assertTrue(result is PlanResult.Fail)
        assertEquals("invalid_plan", result.code)
    }
}
