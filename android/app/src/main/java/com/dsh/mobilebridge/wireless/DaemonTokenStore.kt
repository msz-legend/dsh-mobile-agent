// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.wireless

import android.content.Context
import android.content.SharedPreferences
import com.dsh.mobilebridge.SecurePrefsProvider

/**
 * App 自启 daemon 的 token / 端口持久化。
 *
 * 写进 [SecurePrefsProvider.appPrefs]（EncryptedSharedPreferences，AES256-GCM），
 * 与配对凭据、consent 同一条加密链路；token 在进程重启后仍需可用，
 * 因为 daemon 自己的 token 是持久化在启动参数里的，App 必须记住同一个值才能握手。
 */
class DaemonTokenStore(private val prefs: SharedPreferences) {
    /**
     * B-9：读写器注入化——SharedPreferences 由调用方提供（真机走 SecurePrefsProvider
     * 加密链路，单测用内存 fake），本类只保留纯逻辑，行为可以被 JVM 测试锁住。
     */
    constructor(context: Context) : this(SecurePrefsProvider.appPrefs(context))

    fun readToken(): String? =
        runCatching { prefs.getString(KEY_TOKEN, null) }
            .getOrNull()
            ?.takeIf { DaemonLaunchSpec.isValidToken(it) }

    fun readPort(): Int =
        runCatching { prefs.getInt(KEY_PORT, DaemonLaunchSpec.DEFAULT_DAEMON_PORT) }
            .getOrDefault(DaemonLaunchSpec.DEFAULT_DAEMON_PORT)

    /**
     * @return 是否真正落盘：commit() 结果 + 写后回读校验。
     * B-9（HANDOFF 挂账）：曾经只 log 不校验，EncryptedSharedPreferences 首建异常/commit
     * 失败被吞后 token「看起来保存了」实际没落盘，冷启动回退随机 token。现在失败返回
     * false 并打 W 级日志，调用方可据此提示用户。
     */
    fun save(token: String, port: Int): Boolean {
        require(DaemonLaunchSpec.isValidToken(token)) { "invalid daemon token" }
        require(port in PairingInput.MIN_PORT..PairingInput.MAX_PORT) { "invalid daemon port" }
        // commit() 同步落盘：apply() 的异步写可能在进程被回收前丢失
        // （实测 prefs mtime 不更新、重启后 token 变）。
        val committed =
            runCatching {
                prefs.edit().putString(KEY_TOKEN, token).putInt(KEY_PORT, port).commit()
            }.getOrDefault(false)
        val persisted = committed && readToken() == token
        if (persisted) {
            android.util.Log.i("DaemonTokenStore", "save committed+verified port=$port")
        } else {
            android.util.Log.w("DaemonTokenStore", "save NOT persisted (commit=$committed)")
        }
        return persisted
    }

    fun clear() {
        runCatching { prefs.edit().remove(KEY_TOKEN).remove(KEY_PORT).apply() }
    }

    companion object {
        const val KEY_TOKEN = "shell_daemon_token"
        const val KEY_PORT = "shell_daemon_port"
    }
}
