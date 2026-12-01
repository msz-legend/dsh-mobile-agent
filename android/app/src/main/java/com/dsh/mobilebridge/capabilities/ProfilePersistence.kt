// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import android.content.Context
import org.json.JSONObject

/**
 * Persists the device capability profile (spec §3) in SharedPreferences so the
 * profile UI and the connection component share one source. Manual overrides
 * are stored inside the profile JSON (`manual` set), so a re-probe merge keeps
 * them (ProfileStore.mergeRefresh rule).
 */
object ProfilePersistence {
    private const val PREFS = "dsh_mobile_bridge_profile"
    private const val KEY_PROFILE = "profile_json"

    fun load(ctx: Context): DeviceCapabilityProfile? {
        val raw = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_PROFILE, null)
            ?: return null
        return runCatching { DeviceCapabilityProfile.fromJson(JSONObject(raw)) }.getOrNull()
    }

    fun save(ctx: Context, profile: DeviceCapabilityProfile) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit().putString(KEY_PROFILE, profile.toJson().toString()).apply()
    }

    /** Build a ProfileStore seeded from persisted state, for mergeRefresh on re-probe. */
    fun store(ctx: Context): ProfileStore {
        val store = ProfileStore()
        load(ctx)?.let { store.save(it) }
        return store
    }
}
