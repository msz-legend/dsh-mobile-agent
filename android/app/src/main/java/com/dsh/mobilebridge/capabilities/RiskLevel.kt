package com.dsh.mobilebridge.capabilities

/**
 * Approval granularity (spec §2/§4). Static property of a capability — the plan
 * DSL cannot rewrite it. HIGH = approve one-by-one; LOW = batch into one card.
 */
enum class RiskLevel {
    HIGH,
    LOW
}
