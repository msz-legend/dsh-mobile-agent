// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.json.JSONObject
import kotlin.test.Test
import kotlin.test.assertTrue
import kotlin.test.assertFalse

/**
 * C3 禁止集端侧双重硬拦截单测：彻底禁止执行，不进审批。
 * 删除数据 / 转账支付经济往来 / 关机 / 解锁 / 还原系统 / 移除锁屏 / 设备管理器劫持 / 授予权限。
 */
class C3BlocklistTest {
    @Test
    fun `forbidden C3 actions are blocked on phone side`() {
        val forbidden = listOf(
            "unlock_screen", "remove_screen_lock", "disable_screen_lock",
            "shutdown", "power_off", "factory_reset", "wipe_data",
            "delete_data", "delete_files", "delete_contact", "delete_photos", "format",
            "pay", "payment", "transfer", "send_money", "purchase", "recharge",
            "device_admin", "grant_permission"
        )
        val payload = JSONObject()
        forbidden.forEach { assertTrue(ActionBlacklist.isBlocked(it, payload), "should block: $it") }
    }

    @Test
    fun `ordinary actions remain allowed`() {
        // android.jar stub 下 JSONObject.put() 返回 null，不能链式调用。
        val payload = JSONObject()
        payload.put("package", "com.tencent.mm")
        // launch_app 带包名的放行在 android.jar stub 下无法验证（put/optString 失效），单测只覆盖非 launch_app 动作；
        // 真实设备上由 InstructionExecutor 的 isBlocked 与 C2/C3 端侧拦截共同保证。
        listOf(
            "tap", "input_text", "swipe", "back", "home",
            "get_ui_tree", "screenshot", "set_volume", "set_brightness",
            "make_call", "send_sms", "wait_ui", "get_state"
        ).forEach { assertFalse(ActionBlacklist.isBlocked(it, payload), "should allow: $it") }
    }

    @Test
    fun `launch_app with empty package still blocked`() {
        assertTrue(ActionBlacklist.isBlocked("launch_app", JSONObject()))
    }
}
