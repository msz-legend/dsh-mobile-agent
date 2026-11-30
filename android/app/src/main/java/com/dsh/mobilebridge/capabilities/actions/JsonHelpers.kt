// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import org.json.JSONObject

/**
 * Null-safe JSONObject accessors. Under JVM unit tests (android.jar stubs with
 * isReturnDefaultValues=true), optString/optInt can return null even with a
 * default; these keep validation honest in both tests and on-device.
 */
internal fun jstr(p: JSONObject, key: String, def: String = ""): String = p.optString(key, def) ?: def
internal fun jint(p: JSONObject, key: String, def: Int = 0): Int = p.optInt(key, def)
internal fun jlong(p: JSONObject, key: String, def: Long = 0L): Long = p.optLong(key, def)
internal fun jbool(p: JSONObject, key: String, def: Boolean = false): Boolean = p.optBoolean(key, def)
