// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * 进程内唯一的加密偏好入口。
 *
 * 冷启动审计发现：MainActivity、DeviceAuthStore、ConnectionController 曾各自创建
 * MasterKey/EncryptedSharedPreferences，导致 Keystore/Keymaster Binder 与 AES key 初始化
 * 在主线程重复执行。这里把 MasterKey 与两份加密偏好都收敛为单例；ConnectionController
 * 读取 consent 也必须走这里，避免同名普通 SharedPreferences 读不到加密 key。
 */
object SecurePrefsProvider {
    const val APP_PREFS_NAME = "dsh_mobile_bridge_prefs"
    const val AUTH_PREFS_NAME = "dsh_mobile_bridge_auth"
    const val KEY_CONSENT_GIVEN = "consent_given"

    /** 健康卡自检：无障碍服务是否曾成功绑定过（onServiceConnected 落盘，跨升级/重置保留）。 */
    const val KEY_A11Y_EVER_BOUND = "a11y_ever_bound"

    @Volatile
    private var masterKey: MasterKey? = null

    @Volatile
    private var appPrefs: SharedPreferences? = null

    @Volatile
    private var authPrefs: SharedPreferences? = null

    /** 仅用于测试与 401/解绑后的内存态失效；不删除落盘数据。 */
    @Synchronized
    fun invalidate() {
        masterKey = null
        appPrefs = null
        authPrefs = null
    }

    @Synchronized
    fun appPrefs(context: Context): SharedPreferences {
        appPrefs?.let { return it }
        val key = masterKey ?: MasterKey.Builder(context.applicationContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build().also { masterKey = it }
        return EncryptedSharedPreferences.create(
            context.applicationContext,
            APP_PREFS_NAME,
            key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ).also { appPrefs = it }
    }

    @Synchronized
    fun authPrefs(context: Context): SharedPreferences {
        authPrefs?.let { return it }
        val key = masterKey ?: MasterKey.Builder(context.applicationContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build().also { masterKey = it }
        return EncryptedSharedPreferences.create(
            context.applicationContext,
            AUTH_PREFS_NAME,
            key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        ).also { authPrefs = it }
    }
}
