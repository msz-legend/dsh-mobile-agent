// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import kotlin.test.*

/**
 * Task 9 TDD: degradation advice must be driven by PROFILE FIELDS, never by
 * `if (brand == "...")` branches. Four-brand mock profiles each set the probe
 * fields their ROM is known for; the advisor returns path hints accordingly.
 */
class DegradationAdvisorTest {

    @Test
    fun `powergenie keepalive low points to three settings`() {
        val profile = DeviceCapabilityProfile(brand = "HONOR", keepAlive = "low")
        val advice = DegradationAdvisor.advise("instruction", profile)
        assertTrue(advice.contains("自启动") || advice.contains("后台") || advice.contains("电池"), advice)
    }

    @Test
    fun `restricted settings required points to allow restricted settings`() {
        val profile = DeviceCapabilityProfile(brand = "Xiaomi", api = 35, reasons = mapOf("restrictedSettings" to "sideload"))
        val advice = DegradationAdvisor.advise("accessibility", profile)
        assertTrue(advice.contains("受限设置") || advice.contains("Allow restricted settings") || advice.contains("无障碍"), advice)
    }

    @Test
    fun `bg network restricted gives reconnect hint`() {
        val profile = DeviceCapabilityProfile(brand = "OPPO", reasons = mapOf("bgNetworkRestricted" to "screen-off"))
        val advice = DegradationAdvisor.advise("timeout", profile)
        assertTrue(advice.contains("网络") || advice.contains("后台") || advice.contains("重连"), advice)
    }

    @Test
    fun `screenshot unavailable gives API hint`() {
        val profile = DeviceCapabilityProfile(screenshot = false, api = 29)
        val advice = DegradationAdvisor.advise("screenshot_unsupported", profile)
        assertTrue(advice.contains("Android 11") || advice.contains("API 30") || advice.contains("截图"), advice)
    }

    @Test
    fun `no brand branch - identical fields give identical advice across brands`() {
        val a = DegradationAdvisor.advise("timeout", DeviceCapabilityProfile(brand = "Huawei", reasons = mapOf("bgNetworkRestricted" to "x")))
        val b = DegradationAdvisor.advise("timeout", DeviceCapabilityProfile(brand = "vivo", reasons = mapOf("bgNetworkRestricted" to "x")))
        assertEquals(a, b, "advice must depend on fields, not brand string")
    }

    @Test
    fun `vivo high power consumption points to battery setting`() {
        val profile = DeviceCapabilityProfile(brand = "vivo", reasons = mapOf("highPowerConsumption" to "killed"))
        val advice = DegradationAdvisor.advise("device_offline", profile)
        assertTrue(advice.contains("电池") || advice.contains("后台") || advice.contains("耗电"), advice)
    }
}
