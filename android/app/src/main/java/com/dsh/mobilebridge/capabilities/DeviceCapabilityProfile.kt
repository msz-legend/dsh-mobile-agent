// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import org.json.JSONArray
import org.json.JSONObject

/**
 * Device capability profile learned at install/pair time (spec §3).
 * `manual` holds the set of field names the user overrode in the profile UI;
 * a re-probe must not wipe those fields.
 */
data class DeviceCapabilityProfile(
    val brand: String = "",
    val oem: String = "",
    val api: Int = 0,
    val accessibility: Boolean = false,
    val screenshot: Boolean = false,
    val writeSettings: Boolean = false,
    val webView: String = "",
    val keepAlive: String = "unknown",
    val installedApps: List<String> = emptyList(),
    val uiTreeReadable: Boolean = false,
    val manual: Set<String> = emptySet(),
    val reasons: Map<String, String> = emptyMap()
) {
    /** Pure-Kotlin mirror of the wire shape; unit-testable without android.jar stubs. */
    fun toMap(): Map<String, Any?> = mapOf(
        "brand" to brand,
        "oem" to oem,
        "api" to api,
        "accessibility" to accessibility,
        "screenshot" to screenshot,
        "writeSettings" to writeSettings,
        "webView" to webView,
        "keepAlive" to keepAlive,
        "installedApps" to installedApps,
        "uiTreeReadable" to uiTreeReadable,
        "manual" to manual.toList(),
        "reasons" to reasons
    )

    /**
     * Wire shape for the PC mirror (lib/phone-profile.js validate).
     * Must emit real JSON arrays / object for installedApps, manual and reasons —
     * a plain put(k, List/Map) degrades to a Kotlin toString() string on device
     * org.json, which the PC validator rejects as "must be string[]/object".
     * toMap() is the single source of truth; wrap by runtime type here so the
     * wire types can be unit-tested via toMap() alone (android.jar JSONObject is
     * inert under isReturnDefaultValues).
     */
    fun toJson(): JSONObject = JSONObject().apply {
        toMap().forEach { (k, v) ->
            when (v) {
                is List<*> -> put(k, JSONArray(v))
                is Map<*, *> -> put(k, JSONObject().apply {
                    v.forEach { (kk, vv) -> put(kk.toString(), vv) }
                })
                else -> put(k, v)
            }
        }
    }

    companion object {
        fun fromJson(json: JSONObject): DeviceCapabilityProfile {
            val manualSet = mutableSetOf<String>()
            val ma = json.optJSONArray("manual")
            if (ma != null) for (i in 0 until ma.length()) manualSet.add(ma.optString(i, ""))
            val apps = mutableListOf<String>()
            val aa = json.optJSONArray("installedApps")
            if (aa != null) for (i in 0 until aa.length()) apps.add(aa.optString(i, ""))
            val reasons = mutableMapOf<String, String>()
            val rj = json.optJSONObject("reasons")
            if (rj != null) for (k in rj.keys()) reasons[k] = rj.optString(k, "")
            return DeviceCapabilityProfile(
                brand = json.optString("brand", ""),
                oem = json.optString("oem", ""),
                api = json.optInt("api", 0),
                accessibility = json.optBoolean("accessibility", false),
                screenshot = json.optBoolean("screenshot", false),
                writeSettings = json.optBoolean("writeSettings", false),
                webView = json.optString("webView", ""),
                keepAlive = json.optString("keepAlive", "unknown"),
                installedApps = apps,
                uiTreeReadable = json.optBoolean("uiTreeReadable", false),
                manual = manualSet,
                reasons = reasons
            )
        }
    }
}

/** Read-only probe outcomes, one CapStatus per probe item. */
data class ProbeResult(val statuses: Map<String, CapStatus>)

/**
 * In-memory profile store with manual-override retention (spec §3).
 * Persistence to disk is wired in MainActivity; the merge rule lives here so it
 * can be unit-tested without Android.
 */
class ProfileStore {
    private var saved: DeviceCapabilityProfile? = null
    private val manualValues = mutableMapOf<String, Any>()
    private val manualReasons = mutableMapOf<String, String>()

    fun save(profile: DeviceCapabilityProfile) { saved = profile }

    fun load(): DeviceCapabilityProfile? = saved

    /** User override for a field. value is Boolean/String/Int/List<String>. */
    fun setManual(field: String, value: Any, reason: String = "用户手动覆盖") {
        manualValues[field] = value
        manualReasons[field] = reason
    }

    fun clearManual(field: String) {
        manualValues.remove(field)
        manualReasons.remove(field)
    }

    /** Merge a fresh probe with retained manual values. */
    fun mergeRefresh(probed: DeviceCapabilityProfile): DeviceCapabilityProfile {
        val manual = manualValues.keys.toSet() + probed.manual
        val overrides = manualValues
        val extraReasons = manualReasons.toMutableMap()
        return probed.copy(
            accessibility = (overrides["accessibility"] as? Boolean) ?: probed.accessibility,
            screenshot = (overrides["screenshot"] as? Boolean) ?: probed.screenshot,
            writeSettings = (overrides["writeSettings"] as? Boolean) ?: probed.writeSettings,
            uiTreeReadable = (overrides["uiTreeReadable"] as? Boolean) ?: probed.uiTreeReadable,
            keepAlive = (overrides["keepAlive"] as? String) ?: probed.keepAlive,
            webView = (overrides["webView"] as? String) ?: probed.webView,
            brand = (overrides["brand"] as? String) ?: probed.brand,
            oem = (overrides["oem"] as? String) ?: probed.oem,
            api = (overrides["api"] as? Int) ?: probed.api,
            installedApps = (overrides["installedApps"] as? List<String>) ?: probed.installedApps,
            manual = manual,
            reasons = probed.reasons + extraReasons
        )
    }
}
