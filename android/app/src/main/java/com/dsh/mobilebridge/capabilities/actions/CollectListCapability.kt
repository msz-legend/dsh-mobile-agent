// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import com.dsh.mobilebridge.AccessibilityServiceImpl
import com.dsh.mobilebridge.capabilities.CapResult
import com.dsh.mobilebridge.capabilities.RiskLevel
import com.dsh.mobilebridge.control.ActionResult
import kotlinx.coroutines.delay
import org.json.JSONObject

/** Bounded scroll-and-collect over a list page (e.g. a mail inbox). */
class CollectListCapability : ServiceCapability("collect_list", RiskLevel.HIGH) {
    override fun validate(p: JSONObject): CapResult.Fail? {
        if (fieldsOf(p).isEmpty()) return fail("fields must contain at least one field")
        if (jstr(p, "guardText").isBlank()) return fail("guardText is required")
        val maxScreens = jint(p, "maxScreens", 8)
        if (maxScreens !in 1..30) return fail("maxScreens must be 1..30")
        val settleMs = jlong(p, "settleMs", 250L)
        if (settleMs !in 0L..2000L) return fail("settleMs must be 0..2000")
        val swipe = p.optJSONObject("swipe") ?: return fail("swipe is required")
        if (jint(swipe, "fromX", -1) < 0 || jint(swipe, "fromY", -1) < 0 ||
            jint(swipe, "toX", -1) < 0 || jint(swipe, "toY", -1) < 0
        ) return fail("swipe needs fromX/fromY/toX/toY")
        val durationMs = jlong(swipe, "durationMs", 450L)
        if (durationMs !in 50L..5000L) return fail("swipe.durationMs must be 50..5000")
        if (jstr(p, "stopDate").isNotBlank() && !fieldsOf(p).containsKey("date")) {
            return fail("stopDate requires a 'date' field")
        }
        return null
    }

    override suspend fun doExecute(p: JSONObject, svc: AccessibilityServiceImpl): CapResult {
        val swipe = p.optJSONObject("swipe")!!
        val cfg = ListCollection.Config(
            fields = fieldsOf(p),
            guardText = jstr(p, "guardText"),
            maxScreens = jint(p, "maxScreens", 8),
            settleMs = jlong(p, "settleMs", 250L),
            stopDate = jstr(p, "stopDate").ifBlank { null },
        )
        val result = ListCollection.collect(
            readTree = { (svc.getUiTree(20, false) as? ActionResult.Ok)?.data?.get("tree") as? JSONObject },
            swipe = {
                svc.swipe(
                    jint(swipe, "fromX").toFloat(), jint(swipe, "fromY").toFloat(),
                    jint(swipe, "toX").toFloat(), jint(swipe, "toY").toFloat(),
                    jlong(swipe, "durationMs", 450L),
                ) is ActionResult.Ok
            },
            pause = { delay(cfg.settleMs) },
            config = cfg,
        )
        return when (result) {
            is ListCollection.Result.Ok -> CapResult.Ok(
                mapOf(
                    "items" to result.items.map { it.toMap() },
                    "screens" to result.screens,
                    "stoppedBy" to result.stoppedBy,
                )
            )
            is ListCollection.Result.Fail -> CapResult.Fail(result.code, result.message)
        }
    }

    private fun fieldsOf(p: JSONObject): LinkedHashMap<String, String> {
        val out = LinkedHashMap<String, String>()
        val fields = p.optJSONObject("fields") ?: return out
        val keys = fields.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = jstr(fields, key)
            if (value.isNotBlank()) out[key] = value
        }
        return out
    }

    private fun fail(message: String) = CapResult.Fail("invalid_payload", message)
}
