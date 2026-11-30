// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import com.dsh.mobilebridge.capabilities.*
import com.dsh.mobilebridge.control.ActionResult
import org.json.JSONObject

/** LOW — opening an app is navigation, not an external side effect. */
class LaunchAppCapability : ServiceCapability("launch_app", RiskLevel.LOW) {
    override fun validate(p: JSONObject): CapResult.Fail? =
        if (jstr(p, "package", "").isEmpty()) CapResult.Fail("invalid_payload", "package is required") else null

    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.launchApp(jstr(p, "package", "")).toCapResult()
}

/** One class, three ids (back/home/recents), all LOW navigation. */
class GlobalActionCapability(
    id: String,
    private val actionCode: Int,
    private val actionName: String
) : ServiceCapability(id, RiskLevel.LOW) {
    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.performGlobalActionSafe(actionCode, actionName).toCapResult()
}

/** LOW — read-only wait. */
class WaitUiCapability : ServiceCapability("wait_ui", RiskLevel.LOW) {
    override fun validate(p: JSONObject): CapResult.Fail? =
        if (selectorOf(p) == null) CapResult.Fail("invalid_payload", "selector is required") else null

    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.waitForNode(selectorOf(p)!!, jlong(p, "timeoutMs", 5000L)).toCapResult()
}
