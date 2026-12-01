// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

/**
 * Degradation advice driven purely by profile fields — NO `if (brand == ...)`
 * branches (spec §6 / task 9). Brand is only for display; the probe populates
 * reasons[] with normalized keys, and this advisor maps keys+symptoms to a
 * concrete path hint. Adding a new brand requires only a new probe rule, not a
 * code branch here.
 */
object DegradationAdvisor {
    fun advise(symptom: String, profile: DeviceCapabilityProfile): String {
        val parts = mutableListOf<String>()
        val reasons = profile.reasons

        // Cross-brand general rules, each keyed by a probed field.
        if (symptom.contains("screenshot") && !profile.screenshot) {
            parts += if (profile.api < 30) "截图需 Android 11 / API 30+；当前 API ${profile.api} 不支持，请改用 get_ui_tree" else "截图权限未开，请在无障碍设置中开启「截取屏幕」"
        }
        if (reasons["restrictedSettings"]?.isNotBlank() == true || profile.reasons.containsKey("restrictedSettings")) {
            parts += "侧载应用需在 设置→应用→本应用→右上角→允许受限设置 后才能开启无障碍"
        }
        if (profile.keepAlive.equals("low", ignoreCase = true) ||
            reasons.containsKey("powergenie") || reasons.containsKey("highPowerConsumption")) {
            parts += "后台被系统清理：请开启自启动、把电池策略改为「无限制/手动管理」、并在最近任务中锁定应用"
        }
        if (reasons.containsKey("bgNetworkRestricted")) {
            parts += "熄屏后台断网：请关闭后台网络限制，App 侧会自动重连（指数退避 1s→30s）"
        }
        if (symptom.contains("timeout") && parts.isEmpty()) {
            parts += "指令超时：检查弱网/后台保活；App 会自动重连，重试请用相同 instructionId 保证幂等"
        }
        if (symptom.contains("device_offline") && parts.isEmpty()) {
            parts += "设备离线：确认前台服务未被清理、无障碍仍开启；必要时重新配对"
        }
        if (parts.isEmpty()) parts += "请检查无障碍权限与前台服务后重试"

        return parts.joinToString("；")
    }
}
