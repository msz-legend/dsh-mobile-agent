// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import org.json.JSONObject

/**
 * One atomic phone capability (spec §2). Every action is its own class.
 * riskLevel is a static property used by the PC plan-runner for approval granularity;
 * the plan DSL cannot change it.
 */
interface Capability {
    val id: String
    val minSdk: Int
    val requiredPermissions: List<String>
    val riskLevel: RiskLevel

    /** Read-only precheck. Never mutate device state. */
    fun probe(ctx: ExecContext): CapStatus

    /** Execute the capability with the given args. */
    suspend fun execute(p: JSONObject, ctx: ExecContext): CapResult

    /** Human-readable degradation when the capability is unavailable. */
    fun fallback(reason: String): CapResult
}
