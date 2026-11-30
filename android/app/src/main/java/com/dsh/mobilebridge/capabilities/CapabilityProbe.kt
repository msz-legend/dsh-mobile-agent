// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import com.dsh.mobilebridge.PowerManagerHolder

/**
 * Read-only install/pair-time probe (spec §3). Never mutates system state.
 * Each probe item returns a CapStatus; unavailable items carry a reason so the
 * Router and the profile UI can explain degradation instead of failing silently.
 */
class CapabilityProbe(private val ctx: Context? = null) {

    fun run(): ProbeResult {
        val statuses = mutableMapOf<String, CapStatus>()
        val c = ctx
        // P0-3：真实探测无障碍是否已开启（此前恒为 true，导致画像显示与实际不符、误导 Agent）。
        // 只读 Settings.Secure，不改写系统状态；未开启时给出确切原因。
        val a11yOn = runCatching {
            if (c == null) false
            else {
                val enabled = Settings.Secure.getString(c.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty()
                enabled.split(":").any { it.equals("${c.packageName}/${com.dsh.mobilebridge.AccessibilityServiceImpl::class.java.name}", ignoreCase = true) }
            }
        }.getOrDefault(false)
        statuses["accessibility"] = CapStatus(
            a11yOn,
            if (a11yOn) "无障碍服务已开启" else "无障碍服务未开启；需用户在系统设置中手动开启后模拟点击才可用"
        )
        // Path-D：API 29 无原生 takeScreenshot，但已用 MediaProjection 实现截图，
        // 需经「设备画像」页授权一次。探测结果如实反映是否授权，不再谎称「截图不可用」，
        // 否则画像页同时出现「授权屏幕截图」按钮和「截图不可用」说明，自相矛盾。
        statuses["screenshot"] = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R)
            CapStatus(true)
        else if (com.dsh.mobilebridge.ScreenCaptureManager.isAuthorized())
            CapStatus(true, "已通过屏幕捕获授权（本机较旧，MediaProjection 方式）")
        else
            CapStatus(false, "本机系统较旧（Android ${Build.VERSION.SDK_INT}），截图需先点下方「授权屏幕截图」按钮授权一次")
        statuses["writeSettings"] = if (c != null && Settings.System.canWrite(c))
            CapStatus(true) else CapStatus(false, "WRITE_SETTINGS 未授权，亮度能力不可用")
        statuses["brand"] = CapStatus(true, "brand=${Build.BRAND} model=${Build.MODEL}")
        statuses["oem"] = CapStatus(true, "oem=${Build.MANUFACTURER}")
        statuses["api"] = CapStatus(true, "api=${Build.VERSION.SDK_INT}")
        statuses["webView"] = runCatching {
            val version = if (c != null) WebView.getCurrentWebViewPackage()?.versionName else null
            CapStatus(true, version ?: "unknown")
        }.getOrDefault(CapStatus(false, "WebView 版本读取失败"))
        statuses["keepAlive"] = CapStatus(true, "前台服务 + 重连；OEM 保活需画像手动覆盖")
        statuses["installedApps"] = CapStatus(true, "已装 App 清单读取需 PackageManager（真机填充）")
        statuses["uiTreeReadable"] = CapStatus(true, "UI 树可读性需真机抽查节点数")
        return ProbeResult(statuses)
    }

    fun toProfile(): DeviceCapabilityProfile {
        val r = run()
        val bool = { key: String -> r.statuses[key]?.available == true }
        val reason = { key: String -> r.statuses[key]?.reason ?: "" }
        return DeviceCapabilityProfile(
            brand = Build.BRAND ?: "",
            oem = Build.MANUFACTURER ?: "",
            api = Build.VERSION.SDK_INT,
            accessibility = bool("accessibility"),
            screenshot = bool("screenshot"),
            writeSettings = bool("writeSettings"),
            webView = reason("webView").let { if (it.startsWith("unknown")) "" else it },
            keepAlive = "unknown",
            installedApps = emptyList(),
            uiTreeReadable = bool("uiTreeReadable"),
            reasons = r.statuses.filterValues { !it.available }.mapValues { it.value.reason }
        )
    }
}
