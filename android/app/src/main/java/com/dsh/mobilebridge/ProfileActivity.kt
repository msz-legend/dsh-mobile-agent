// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Activity
import android.content.Intent
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.dsh.mobilebridge.capabilities.CapabilityProbe
import com.dsh.mobilebridge.capabilities.DeviceCapabilityProfile
import com.dsh.mobilebridge.capabilities.ProfilePersistence
import com.google.android.material.button.MaterialButton

/**
 * 画像可视化 UI（spec §3 用户确认⑤ / 任务 8）。
 * 展示安装时学习到的设备能力画像；支持重新学习（探测刷新，保留 manual 覆盖）；
 * 每项可手动开关/覆盖，manual 标记明示，清除覆盖回到探测值。
 */
class ProfileActivity : AppCompatActivity() {

    companion object {
        private const val REQ_CAPTURE = 3201
    }

    private lateinit var summary: TextView
    private lateinit var fields: TextView
    private lateinit var toggles: LinearLayout
    private var profile: DeviceCapabilityProfile = DeviceCapabilityProfile()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_profile)
        summary = findViewById(R.id.profileSummary)
        fields = findViewById(R.id.profileFields)
        toggles = findViewById(R.id.profileToggles)
        findViewById<MaterialButton>(R.id.profileCloseButton).setOnClickListener { finish() }
        findViewById<MaterialButton>(R.id.profileReprobeButton).setOnClickListener { reprobe() }
        findViewById<MaterialButton>(R.id.profileCaptureAuthButton).setOnClickListener { requestCaptureAuthorization() }
        findViewById<MaterialButton>(R.id.profileWirelessButton).setOnClickListener {
            startActivity(Intent(this, WirelessSelfStartActivity::class.java))
        }
        load()
    }

    /** API 29 截图走 MediaProjection：必须经 Activity 弹系统授权框，token 交给单例持有。 */
    private fun requestCaptureAuthorization() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            Toast.makeText(this, R.string.profile_capture_native, Toast.LENGTH_SHORT).show()
            return
        }
        if (ScreenCaptureManager.isAuthorizing()) return
        try {
            val mgr = getSystemService(MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            ScreenCaptureManager.markAuthorizing(true)
            @Suppress("DEPRECATION")
            startActivityForResult(mgr.createScreenCaptureIntent(), REQ_CAPTURE)
        } catch (e: Exception) {
            ScreenCaptureManager.markAuthorizing(false)
            Toast.makeText(this, getString(R.string.profile_capture_failed, e.message), Toast.LENGTH_SHORT).show()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_CAPTURE) {
            ScreenCaptureManager.authorize(this, resultCode, data)
            val ok = ScreenCaptureManager.isAuthorized()
            Toast.makeText(
                this,
                if (ok) R.string.profile_capture_granted else R.string.profile_capture_denied,
                Toast.LENGTH_SHORT
            ).show()
            // 授权成功后把截图能力标记为可用（manual 覆盖，重探测不会抹掉）
            if (ok) {
                profile = profile.copy(
                    screenshot = true,
                    manual = profile.manual + "screenshot"
                )
                ProfilePersistence.save(this, profile)
            }
            render()
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    private fun load() {
        // P0-3：每次打开页面都对动态字段（无障碍/写设置/WebView）重新探测，
        // 且保留用户 manual 覆盖，避免画像显示与系统实际状态不一致。
        val stored = ProfilePersistence.load(this)
        val fresh = runCatching { CapabilityProbe(this).toProfile() }.getOrDefault(DeviceCapabilityProfile())
        profile = if (stored != null) mergeWithManual(fresh, stored) else fresh
        ProfilePersistence.save(this, profile)
        render()
    }

    /** 以新探测值为底，保留 stored 中标记为 manual 的字段（不被重探测覆盖）。 */
    private fun mergeWithManual(fresh: DeviceCapabilityProfile, stored: DeviceCapabilityProfile): DeviceCapabilityProfile {
        val m = stored.manual
        return fresh.copy(
            accessibility = if ("accessibility" in m) stored.accessibility else fresh.accessibility,
            screenshot = if ("screenshot" in m) stored.screenshot else fresh.screenshot,
            writeSettings = if ("writeSettings" in m) stored.writeSettings else fresh.writeSettings,
            uiTreeReadable = if ("uiTreeReadable" in m) stored.uiTreeReadable else fresh.uiTreeReadable,
            keepAlive = if ("keepAlive" in m) stored.keepAlive else fresh.keepAlive,
            webView = if ("webView" in m) stored.webView else fresh.webView,
            installedApps = if ("installedApps" in m) stored.installedApps else fresh.installedApps,
            manual = m,
            reasons = fresh.reasons + stored.reasons
        )
    }

    private fun reprobe() {
        val fresh = runCatching { CapabilityProbe(this).toProfile() }.getOrDefault(profile)
        profile = mergeWithManual(fresh, profile)
        ProfilePersistence.save(this, profile)
        render()
    }

    private fun render() {
        summary.text = describe()
        val yn = { v: Boolean -> if (v) "支持" else "不支持" }
        fields.text = buildString {
            appendLine("设备：${profile.oem.ifEmpty { "未知厂商" }} ${profile.brand}（Android ${profile.api}）")
            appendLine("自动点击：${yn(profile.accessibility)}${mark("accessibility")}")
            appendLine("屏幕截图：${screenshotLabel()}${mark("screenshot")}")
            appendLine("修改亮度：${yn(profile.writeSettings)}${mark("writeSettings")}")
            appendLine("界面读取：${yn(profile.uiTreeReadable)}${mark("uiTreeReadable")}")
            appendLine("WebView：${profile.webView.ifEmpty { "未知" }}")
            appendLine("后台保活：${keepAliveLabel(profile.keepAlive)}")
            appendLine("已识别应用：${if (profile.installedApps.isEmpty()) "0 个（点重新学习补充）" else profile.installedApps.joinToString()}")
            if (profile.reasons.isNotEmpty()) {
                appendLine("说明：")
                profile.reasons.forEach { (k, v) -> appendLine("  · ${reasonLabel(k)}：$v") }
            }
        }
        toggles.removeAllViews()
        listOf(
            "accessibility" to "自动点击（无障碍）",
            "screenshot" to "屏幕截图",
            "writeSettings" to "修改系统设置（亮度）",
            "uiTreeReadable" to "界面内容读取"
        ).forEach { (key, label) ->
            val box = CheckBox(this).apply {
                text = "$label${if (key in profile.manual) "（手动）" else "（探测）"}"
                isChecked = when (key) {
                    "accessibility" -> profile.accessibility
                    "screenshot" -> profile.screenshot
                    "writeSettings" -> profile.writeSettings
                    else -> profile.uiTreeReadable
                }
                setOnCheckedChangeListener { _, checked ->
                    val store = ProfilePersistence.store(this@ProfileActivity)
                    store.setManual(key, checked, "UI 手动覆盖")
                    profile = store.mergeRefresh(profile)
                    ProfilePersistence.save(this@ProfileActivity, profile)
                    render()
                }
            }
            toggles.addView(box)
        }
    }

    private fun screenshotLabel() = when {
        profile.screenshot -> "支持"
        profile.api < 30 -> "需授权（点下方按钮）"
        else -> "不支持"
    }

    private fun keepAliveLabel(v: String) = when (v) {
        "low" -> "较弱（可能被系统清理，建议关闭电池优化）"
        "strong" -> "较强"
        else -> "未探测（建议在系统设置中关闭电池优化）"
    }

    private fun reasonLabel(k: String) = when (k) {
        "accessibility" -> "自动点击"
        "screenshot" -> "屏幕截图"
        "writeSettings" -> "修改系统设置"
        "restrictedSettings" -> "受限设置"
        "powergenie" -> "后台保活"
        "highPowerConsumption" -> "省电限制"
        "bgNetworkRestricted" -> "后台联网"
        else -> k
    }

    private fun mark(key: String) = if (key in profile.manual) "（手动设定）" else ""

    private fun describe(): String =
        "${profile.brand.ifEmpty { "设备" }} Android ${profile.api} · " +
            "自动点击=${if (profile.accessibility) "开" else "关"} · " +
            "截图=${if (profile.screenshot) "开" else "关"} · " +
            "识别应用 ${profile.installedApps.size} 个"
}
