// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import android.app.AppOpsManager
import android.content.Context
import android.os.Build
import android.provider.Settings

/**
 * A11yKeeper 的真机适配层：把纯 Kotlin 的 [SecureSettingsAccess] 接到 Settings.Secure。
 *
 * 这里是唯一允许依赖 android.jar 的地方——A11yKeeper 核心保持零 Android 依赖，
 * 才能在 JVM 单测里被完整验证。所有系统 API 调用都收敛异常：
 * 没权限 / 被 ROM 拒绝时返回 false，让核心走 NeedPermission 或退避，绝不崩进程。
 */
class AndroidSecureSettingsAccess(context: Context) : SecureSettingsAccess {
    private val appContext = context.applicationContext
    private val resolver = appContext.contentResolver
    private val appOps = appContext.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
    private val uid = appContext.applicationInfo.uid
    private val packageName = appContext.packageName

    /**
     * 优先用 AppOps 探测 WRITE_SECURE_SETTINGS。该权限是 signature|privileged，
     * 普通运行时申请不到，只能由自连 ADB / Shizuku / root 授给；
     * 没有时 noteOp 返回非 MODE_ALLOWED，核心会自动降级为不写。
     *
     * MODE_DEFAULT 等模糊态不在这里冒险，交给真正的写入去裁决——有些 ROM
     * 的 AppOps 状态滞后，实际 putString 才是唯一可信的事实来源。
     */
    override fun canWrite(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT && appOps != null) {
            // OPSTR_WRITE_SECURE_SETTINGS 是 @hide 常量，公开 SDK 没有；AppOps 的 op 名就是
            // 下面这个字符串（与 frameworks/base 的 OPSTR_WRITE_SECURE_SETTINGS 值一致）。
            return try {
                appOps.noteOp(OPSTR_WRITE_SECURE_SETTINGS, uid, packageName) ==
                    AppOpsManager.MODE_ALLOWED
            } catch (e: SecurityException) {
                false
            } catch (e: Throwable) {
                false
            }
        }
        // 极老设备的兜底：拿不到 AppOps 时，读一次再原值回写探权限。
        // 注意读不到（null）时直接判失败，绝不写空串——那会清空所有无障碍服务。
        return try {
            val current = Settings.Secure.getString(resolver, SETTING) ?: return false
            Settings.Secure.putString(resolver, SETTING, current)
            true
        } catch (e: Throwable) {
            false
        }
    }

    /**
     * Settings.Secure 用 ":" 分隔多个组件，空项/空白必须过滤掉再交给决策层。
     * 区分两种"空"：getString 返回 null（键不存在）= 确认真空 → 空集；
     * 抛异常（SecurityException / provider 故障）= 读失败 → null，交给 A11yKeeper 跳过本轮。
     */
    override fun enabledServices(): Set<String>? = try {
        val raw = Settings.Secure.getString(resolver, SETTING)
        // 与 shell 侧对称：个别 provider/ROM 把缺失键读成字面量 "null"，同样是确认真空。
        if (raw.isNullOrEmpty() || raw == "null") {
            emptySet()
        } else {
            raw.split(':').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
        }
    } catch (e: Throwable) {
        null
    }

    /**
     * 写失败一律返回 false，不抛异常：SecurityException 表示权限被撤，
     * 其它异常（ROM 拒绝、SettingsProvider 死锁）走同一退避路径即可。
     * 排序是为了让写入内容稳定，便于日志比对、避免无谓的 provider 写放大。
     */
    override fun setEnabledServices(services: Set<String>): Boolean = try {
        val value = services.sorted().joinToString(":")
        Settings.Secure.putString(resolver, SETTING, value)
        true
    } catch (e: SecurityException) {
        false
    } catch (e: Throwable) {
        false
    }

    private companion object {
        const val SETTING = Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES
        /** AppOpsManager.OPSTR_WRITE_SECURE_SETTINGS 的公开字面量（该常量是 @hide）。 */
        const val OPSTR_WRITE_SECURE_SETTINGS = "android:write_secure_settings"
    }
}
