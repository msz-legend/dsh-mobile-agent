// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

/**
 * Pure-Kotlin plan model (spec §5/§6). Keeping this free of android.jar JSON
 * types makes the router fully unit-testable on the JVM; the JSON adapter below
 * is the only place that touches org.json on the device.
 */
data class PlanStep(val cap: String, val args: Map<String, Any?>)
data class PlanModel(val steps: List<PlanStep>, val onFailure: String = "stop_and_report", val maxSteps: Int = 32)

/** Outcome of a phone-side plan execution. */
sealed class PlanResult {
    data class Ok(val results: List<CapResult>) : PlanResult()
    data class Fail(val code: String, val message: String) : PlanResult()
}

/**
 * Phone-side plan router (spec §5). Re-validates the declared plan locally —
 * the phone NEVER trusts PC grouping or a script-supplied risk field. It only
 * checks shape / cap registration / control-flow spoof keys, then dispatches
 * each step to the registered capability in order. Approval is NOT done here:
 * per spec §7 the graded approval lives on the PC; this router only prechecks
 * and executes the already-approved group.
 */
class PlanRouter(private val registry: CapabilityRegistry) {

    companion object {
        private val CONTROL_KEYS = setOf(
            "if", "else", "while", "for", "loop", "goto", "switch", "case", "break", "continue",
            "function", "fn", "eval", "code", "script", "condition", "when", "do", "return",
            "riskLevel", "risk", "approval", "approve", "autoApprove", "bypass"
        )
        private const val MAX_STEPS_HARD = 64
    }

    private fun scanArgs(value: Any?): String? {
        when (value) {
            is Map<*, *> -> for ((k, v) in value) {
                val key = k?.toString() ?: continue
                if (key in CONTROL_KEYS) return key
                scanArgs(v)?.let { return it }
            }
            is List<*> -> for (item in value) scanArgs(item)?.let { return it }
            is Iterable<*> -> for (item in value) scanArgs(item)?.let { return it }
        }
        return null
    }

    suspend fun run(plan: PlanModel, ctx: ExecContext): PlanResult {
        if (plan.steps.isEmpty()) return PlanResult.Fail("invalid_plan", "steps empty")
        if (plan.maxSteps !in 1..MAX_STEPS_HARD || plan.steps.size > plan.maxSteps) {
            return PlanResult.Fail("invalid_plan", "steps over limit")
        }
        if (plan.onFailure !in setOf("stop_and_report", "continue")) {
            return PlanResult.Fail("invalid_plan", "invalid on_failure")
        }
        // Validate ALL steps before executing ANY (unknown cap / spoof fails atomically).
        for (step in plan.steps) {
            if (step.cap.isEmpty()) return PlanResult.Fail("invalid_plan", "cap missing")
            if (registry.get(step.cap) == null) return PlanResult.Fail("unknown_cap", "cap=${step.cap} not registered")
            val hit = scanArgs(step.args)
            if (hit != null) return PlanResult.Fail("invalid_plan", "control/risk spoof field: $hit")
        }

        val results = mutableListOf<CapResult>()
        for (step in plan.steps) {
            val capability = registry.get(step.cap)!!
            val argsJson = PlanJsonAdapter.argsToJson(step.args)
            val precheck = capability.probe(ctx)
            val res = if (!precheck.available) capability.fallback(precheck.reason) else capability.execute(argsJson, ctx)
            results.add(res)
            if (res is CapResult.Fail && plan.onFailure != "continue") {
                return PlanResult.Fail(res.code, res.message)
            }
        }
        return PlanResult.Ok(results)
    }
}
