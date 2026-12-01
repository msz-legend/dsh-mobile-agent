// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * ConnectionService FGS 类型分流单测（纯函数，不依赖 Android framework）。
 * 锁定 Android 14+ 保活服务误用 mediaProjection 类型导致的启动崩溃回归：
 *   API 34/35/37 必须用 specialUse（无 projection 授权时 mediaProjection 会 SecurityException）
 *   API 30-33 用 specialUse（截图走 AccessibilityService.takeScreenshot）
 *   API 29 用 mediaProjection（Path-D MediaProjection 截图需要，且无类型权限检查）
 *   API 28- 无类型
 */
class ConnectionServiceFgsTest {

    @Test
    fun `android 14 plus uses specialUse not mediaProjection`() {
        // Android 14 = API 34, 15 = 35, 17 = 37（问题设备 OPPO Android 17）
        for (sdk in listOf(34, 35, 37)) {
            assertEquals(
                "API $sdk must use SPECIAL_USE (mediaProjection crashes without a live grant)",
                ConnectionService.FGS_TYPE_SPECIAL_USE,
                ConnectionService.fgsTypeForSdk(sdk)
            )
        }
    }

    @Test
    fun `api 30 to 33 use specialUse`() {
        for (sdk in 30..33) {
            assertEquals(
                "API $sdk screenshots use AccessibilityService.takeScreenshot",
                ConnectionService.FGS_TYPE_SPECIAL_USE,
                ConnectionService.fgsTypeForSdk(sdk)
            )
        }
    }

    @Test
    fun `api 29 keeps mediaProjection for Path-D screenshot`() {
        assertEquals(
            ConnectionService.FGS_TYPE_MEDIA_PROJECTION,
            ConnectionService.fgsTypeForSdk(29)
        )
    }

    @Test
    fun `pre-29 uses no explicit type`() {
        for (sdk in listOf(21, 26, 28)) {
            assertEquals(ConnectionService.FGS_TYPE_NONE, ConnectionService.fgsTypeForSdk(sdk))
        }
    }

    @Test
    fun `specialUse and mediaProjection flags match Android ServiceInfo constants`() {
        // Verified via javap on android-35 android.jar:
        //   FOREGROUND_SERVICE_TYPE_SPECIAL_USE      = 1073741824 (0x40000000)
        //   FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION = 32         (0x20)
        assertEquals(1073741824, ConnectionService.FGS_TYPE_SPECIAL_USE)
        assertEquals(32, ConnectionService.FGS_TYPE_MEDIA_PROJECTION)
        // Declared manifest flag is 0x40000020; both types must be subsets of it.
        val declared = ConnectionService.FGS_TYPE_SPECIAL_USE or ConnectionService.FGS_TYPE_MEDIA_PROJECTION
        assertEquals(0x40000020, declared)
    }
}
