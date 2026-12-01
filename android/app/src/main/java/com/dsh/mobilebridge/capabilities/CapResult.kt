// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

/**
 * Result of a capability's read-only precheck (spec §2 probe).
 * available=false must carry a human-readable reason so the Router can degrade.
 */
data class CapStatus(
    val available: Boolean,
    val reason: String = "",
    val suggestion: String? = null
)

/** Structured result returned by a capability execution. */
sealed class CapResult {
    data class Ok(val data: Map<String, Any?> = emptyMap()) : CapResult()
    data class Fail(val code: String, val message: String, val suggestion: String? = null) : CapResult()
}
