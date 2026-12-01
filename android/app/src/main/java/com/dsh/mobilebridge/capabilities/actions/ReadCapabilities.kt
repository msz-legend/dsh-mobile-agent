// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import android.os.Build
import com.dsh.mobilebridge.capabilities.*
import com.dsh.mobilebridge.control.ActionResult
import org.json.JSONObject

/** LOW — read-only UI tree. Service-dependent. */
class GetUiTreeCapability : ServiceCapability("get_ui_tree", RiskLevel.LOW) {
    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.getUiTree(jint(p, "maxDepth", 20), jbool(p, "compact", true)).toCapResult()
}

/** LOW — read-only screenshot; probe gates on SDK >= API 30 (R). */
class ScreenshotCapability : ServiceCapability("screenshot", RiskLevel.LOW) {
    override fun probe(ctx: ExecContext): CapStatus {
        if (ctx.deviceSdk < Build.VERSION_CODES.R) {
            return CapStatus(false, "截图需要 Android 11+ (API 30+)", "升级系统或用 get_ui_tree 替代")
        }
        return super.probe(ctx)
    }

    override suspend fun doExecute(p: JSONObject, svc: com.dsh.mobilebridge.AccessibilityServiceImpl): CapResult =
        svc.takeScreenshot(jint(p, "maxWidth", 1080), jstr(p, "format", "JPEG"), "").toCapResult()
}

/** LOW — read-only state; works without service (reports accessibilityOn=false). */
class GetStateCapability : Capability {
    override val id = "get_state"
    override val minSdk = 29
    override val requiredPermissions = emptyList<String>()
    override val riskLevel = RiskLevel.LOW

    override fun probe(ctx: ExecContext): CapStatus = CapStatus(true)

    override suspend fun execute(p: JSONObject, ctx: ExecContext): CapResult = CapResult.Ok(mapOf(
        "accessibilityOn" to (ctx.service?.isServiceConnected() ?: false),
        "canScreenshot" to (ctx.deviceSdk >= Build.VERSION_CODES.R && (ctx.service?.isServiceConnected() ?: false)),
        "screenOn" to true
    ))

    override fun fallback(reason: String): CapResult = CapResult.Fail("unavailable", reason)
}
