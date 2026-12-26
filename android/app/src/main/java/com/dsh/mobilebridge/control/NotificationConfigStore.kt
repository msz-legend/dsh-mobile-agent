// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.content.Context
import android.util.Log
import org.json.JSONArray

/**
 * 通知正文白名单的设备端持久化（SharedPreferences）。
 *
 * update_config 帧到达后的落地点：解析（纯 JVM 可测）→ [NotificationPolicy.updateContentPackages]
 * 动态生效 → 写 SharedPreferences。进程冷启动时 [load] 恢复，PC settings 表与这里互为备份，
 * 任一侧重启都收敛到同一份白名单。
 */
object NotificationConfigStore {
    private const val TAG = "NotificationConfigStore"
    private const val PREFS_NAME = "notification_config"
    private const val KEY_PACKAGES = "content_packages"

    /**
     * 解析 PC 下发的包列表 JSON（纯 JVM，无 Android 依赖）。
     * 非法输入 fail-closed 返回 null：非数组、空表、超 64 项、含非字符串或形状不符的包名。
     */
    fun parsePackagesJson(json: String?): List<String>? {
        if (json.isNullOrEmpty()) return null
        return try {
            val array = JSONArray(json)
            if (array.length() == 0 || array.length() > 64) return null
            val list = ArrayList<String>(array.length())
            for (i in 0 until array.length()) {
                val item = array.getString(i)
                if (item.length > 121 || !NotificationPolicy.PACKAGE_REGEX.matches(item)) return null
                list.add(item)
            }
            list
        } catch (e: Exception) {
            null
        }
    }

    /** 应用并持久化；返回是否生效（非法列表不动现有状态）。 */
    fun apply(context: Context, packages: List<String>): Boolean {
        if (!NotificationPolicy.updateContentPackages(packages)) return false
        return try {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_PACKAGES, JSONArray(NotificationPolicy.contentPackages.toList().sorted()).toString())
                .apply()
            true
        } catch (e: Exception) {
            // 动态生效已成功，持久化失败只影响重启后的恢复。
            Log.w(TAG, "persist content packages failed", e)
            false
        }
    }

    /** 进程冷启动恢复；无持久化值或解析失败时保持默认白名单。 */
    fun load(context: Context) {
        val json = try {
            context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getString(KEY_PACKAGES, null)
        } catch (e: Exception) {
            Log.w(TAG, "load content packages failed", e)
            null
        }
        val packages = parsePackagesJson(json) ?: return
        NotificationPolicy.updateContentPackages(packages)
    }
}
