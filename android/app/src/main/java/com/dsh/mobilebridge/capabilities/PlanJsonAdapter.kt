// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import org.json.JSONArray
import org.json.JSONObject

/**
 * JSON <-> pure-Kotlin plan conversion. Only this file touches android.jar JSON
 * types (inert under JVM unit tests), so it is kept thin and deterministic.
 */
object PlanJsonAdapter {
    fun argsToJson(args: Map<String, Any?>): JSONObject {
        val out = JSONObject()
        for ((k, v) in args) {
            when (v) {
                null -> out.put(k, JSONObject.NULL)
                // fromJson() stores nested objects/arrays as native org.json values;
                // pass them through unchanged. Turning them into a String here would
                // make selectorOf()/matchIndex reading fail downstream.
                is JSONObject, is JSONArray -> out.put(k, v)
                is Map<*, *> -> out.put(k, argsToJson(v.map { it.key.toString() to it.value }.toMap()))
                is Collection<*> -> out.put(k, JSONArray(v.toList()))
                is Number, is Boolean, is String -> out.put(k, v)
                else -> out.put(k, v.toString())
            }
        }
        return out
    }

    fun fromJson(plan: JSONObject): PlanModel {
        val steps = mutableListOf<PlanStep>()
        val arr = plan.optJSONArray("steps")
        if (arr != null) for (i in 0 until arr.length()) {
            val s = arr.optJSONObject(i) ?: continue
            val cap = s.optString("cap", "")
            val aObj = s.optJSONObject("args")
            val args = mutableMapOf<String, Any?>()
            if (aObj != null) for (k in aObj.keys()) args[k] = aObj.opt(k)
            steps.add(PlanStep(cap, args))
        }
        return PlanModel(
            steps = steps,
            onFailure = plan.optString("on_failure", "stop_and_report"),
            maxSteps = plan.optInt("max_steps", 32)
        )
    }
}
