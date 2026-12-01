// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import com.dsh.mobilebridge.capabilities.*
import org.json.JSONObject

/** HIGH — tap changes external UI state. */
class TapCapability : ServiceCapability("tap", RiskLevel.HIGH) {
    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult {
        val s = selectorOf(p)
        val hasX = p.has("x"); val hasY = p.has("y")
        if (s == null && !(hasX && hasY)) return CapResult.Fail("invalid_payload", "selector or x/y required")
        val x = if (hasX && hasY) p.getDouble("x").toFloat() else null
        val y = if (hasX && hasY) p.getDouble("y").toFloat() else null
        return svc.tap(s, x, y).toCapResult()
    }
}

/** HIGH — input_text mutates a field. */
class InputTextCapability : ServiceCapability("input_text", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? =
        if (jstr(p, "text", "").isEmpty()) CapResult.Fail("invalid_payload", "text is required") else null

    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.inputText(jstr(p, "text", ""), selectorOf(p)).toCapResult()
}

/** HIGH — swipe changes external UI state. */
class SwipeCapability : ServiceCapability("swipe", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? {
        val coords = listOf("fromX", "fromY", "toX", "toY")
        return if (coords.any { !p.has(it) }) CapResult.Fail("invalid_payload", "swipe requires fromX/fromY/toX/toY") else null
    }

    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.swipe(
            p.getDouble("fromX").toFloat(), p.getDouble("fromY").toFloat(),
            p.getDouble("toX").toFloat(), p.getDouble("toY").toFloat(),
            jlong(p, "durationMs", 300L)
        ).toCapResult()
}
