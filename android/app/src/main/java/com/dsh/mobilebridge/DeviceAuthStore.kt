// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/** Stores device token + connection channels in EncryptedSharedPreferences (§6). */
class DeviceAuthStore(context: Context) {
    private val prefs: SharedPreferences

    init {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()

        prefs = EncryptedSharedPreferences.create(
            context,
            "dsh_mobile_bridge_auth",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }

    var deviceToken: String?
        get() = prefs.getString(KEY_TOKEN, null)
        set(value) {
            prefs.edit().putString(KEY_TOKEN, value).apply()
        }

    /** P0-1: 配对成功后保存的服务器根地址（含 scheme）——即当前生效通道。 */
    var publicBase: String?
        get() = prefs.getString(KEY_PUBLIC_BASE, null)
        set(value) {
            prefs.edit().putString(KEY_PUBLIC_BASE, value).apply()
        }

    /** 候选通道列表 JSON 数组（来自 PC /channels.json），供手动切换/自动容灾用。 */
    var channelsJson: String?
        get() = prefs.getString(KEY_CHANNELS_JSON, null)
        set(value) {
            prefs.edit().putString(KEY_CHANNELS_JSON, value).apply()
        }

    /** 上次容灾轮换到的通道 base；避免断网刷新列表后回到已失败通道抖动。 */
    var lastFailoverBase: String?
        get() = prefs.getString(KEY_LAST_FAILOVER_BASE, null)
        set(value) {
            prefs.edit().putString(KEY_LAST_FAILOVER_BASE, value).apply()
        }

    companion object {
        private const val KEY_TOKEN = "device_token"
        private const val KEY_PUBLIC_BASE = "public_base"
        private const val KEY_CHANNELS_JSON = "channels_json"
        private const val KEY_LAST_FAILOVER_BASE = "last_failover_base"
    }
}
