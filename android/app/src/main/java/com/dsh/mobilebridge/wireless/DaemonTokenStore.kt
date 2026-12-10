// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.Context
import com.dsh.mobilebridge.SecurePrefsProvider

/**
 * App 自启 daemon 的 token / 端口持久化。
 *
 * 写进 [SecurePrefsProvider.appPrefs]（EncryptedSharedPreferences，AES256-GCM），
 * 与配对凭据、consent 同一条加密链路；token 在进程重启后仍需可用，
 * 因为 daemon 自己的 token 是持久化在启动参数里的，App 必须记住同一个值才能握手。
 */
class DaemonTokenStore(context: Context) {
    private val prefs = SecurePrefsProvider.appPrefs(context)

    fun readToken(): String? = prefs.getString(KEY_TOKEN, null)?.takeIf { DaemonLaunchSpec.isValidToken(it) }

    fun readPort(): Int = prefs.getInt(KEY_PORT, DaemonLaunchSpec.DEFAULT_DAEMON_PORT)

    fun save(token: String, port: Int) {
        require(DaemonLaunchSpec.isValidToken(token)) { "invalid daemon token" }
        require(port in PairingInput.MIN_PORT..PairingInput.MAX_PORT) { "invalid daemon port" }
        // 用 commit() 同步落盘：save() 常在后台线程/短生命周期组件里调用，
        // apply() 的异步写可能在进程被回收前丢失（实测 prefs mtime 不更新、重启后 token 变）。
        val ok = prefs.edit().putString(KEY_TOKEN, token).putInt(KEY_PORT, port).commit()
        android.util.Log.i("DaemonTokenStore", "save commit=" + ok)
    }

    fun clear() {
        prefs.edit().remove(KEY_TOKEN).remove(KEY_PORT).apply()
    }

    companion object {
        const val KEY_TOKEN = "shell_daemon_token"
        const val KEY_PORT = "shell_daemon_port"
    }
}
