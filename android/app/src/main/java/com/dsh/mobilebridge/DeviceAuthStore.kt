package com.dsh.mobilebridge

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/** Stores device token in EncryptedSharedPreferences (§6). */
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

    /** P0-1: 配对成功后保存的服务器根地址（含 scheme）。 */
    var publicBase: String?
        get() = prefs.getString(KEY_PUBLIC_BASE, null)
        set(value) {
            prefs.edit().putString(KEY_PUBLIC_BASE, value).apply()
        }

    companion object {
        private const val KEY_TOKEN = "device_token"
        private const val KEY_PUBLIC_BASE = "public_base"
    }
}
