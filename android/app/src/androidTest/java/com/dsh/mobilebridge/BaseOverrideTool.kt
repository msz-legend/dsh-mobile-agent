// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 实测辅助（仅 androidTest，不出现在正式流程）：临时把 publicBase 指向 mock
 * 服务器以复现「edge 401/502 纯文本错误页」，测完从备份还原。配对令牌不动。
 *
 * 用法（先 force-stop 应用再执行，避免与运行中进程争抢加密偏好文件）：
 *   设置：adb shell am instrument -w -e mockBase http://127.0.0.1:47999 -e clearCache 1 \
 *          -e class com.dsh.mobilebridge.BaseOverrideTool \
 *          com.dsh.mobilebridge.test/androidx.test.runner.AndroidJUnitRunner
 *   还原：同上去掉 -e mockBase（备份存 filesDir/dmb_base_backup.txt 与 dmb_cache_backup.txt）。
 */
@RunWith(AndroidJUnit4::class)
class BaseOverrideTool {
    @Test
    fun applyOrRestoreBaseOverride() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        val authPrefs = SecurePrefsProvider.authPrefs(ctx)
        val args = InstrumentationRegistry.getArguments()
        val mockBase = args.getString("mockBase")?.trim()?.takeIf { it.isNotEmpty() }
        val backup = File(ctx.filesDir, "dmb_base_backup.txt")
        val cacheBackup = File(ctx.filesDir, "dmb_cache_backup.txt")
        val appPrefs = SecurePrefsProvider.appPrefs(ctx)
        val currentBase = authPrefs.getString("public_base", null)
        println("DBMTEST hasToken=${!authPrefs.getString("device_token", null).isNullOrEmpty()} currentBase=$currentBase")

        val restoreToken = args.getString("restoreToken")?.trim()?.takeIf { it.isNotEmpty() }
        if (restoreToken != null) {
            // 必须 commit()：instrumentation 进程退出快，apply() 的异步落盘可能来不及。
            authPrefs.edit().putString("device_token", restoreToken).commit()
            println("DBMTEST tokenRestored")
        }

        if (mockBase != null) {
            if (!backup.exists()) backup.writeText(currentBase.orEmpty())
            println("DBMTEST oldBase=$currentBase")
            authPrefs.edit().putString("public_base", mockBase).commit()
            println("DBMTEST overrideApplied=$mockBase")
            if (args.getString("clearCache") == "1") {
                val cached = appPrefs.getString(SessionCache.KEY, null)
                if (!cacheBackup.exists()) cacheBackup.writeText(cached.orEmpty())
                appPrefs.edit().remove(SessionCache.KEY).commit()
                println("DBMTEST cacheCleared")
            }
        } else {
            val restored =
                args.getString("restoreBase")?.trim()?.takeIf { it.isNotEmpty() }
                    ?: backup.takeIf { it.exists() }?.readText()?.trim()?.takeIf { it.isNotEmpty() }
                    ?: currentBase
            if (restored != null) {
                authPrefs.edit().putString("public_base", restored).commit()
                println("DBMTEST baseRestored=$restored")
            } else {
                println("DBMTEST noBackup; baseUntouched=$currentBase")
            }
            backup.delete()
            if (cacheBackup.exists()) {
                val cached = cacheBackup.readText()
                if (cached.isNotEmpty()) appPrefs.edit().putString(SessionCache.KEY, cached).commit()
                cacheBackup.delete()
                println("DBMTEST cacheRestored")
            }
        }
    }
}
