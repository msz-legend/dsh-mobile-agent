// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import android.accessibilityservice.AccessibilityService
import com.dsh.mobilebridge.capabilities.actions.*

/**
 * Single assembly point for the 17 atomic capabilities (spec §2).
 * The registry here is the canonical set; PC-side JS mirror (phone-plan-schema.js)
 * must keep the same 17 ids (static test in Task 6).
 */
object CapabilityCatalog {
    fun create(): CapabilityRegistry {
        val reg = CapabilityRegistry()
        reg.register(TapCapability())
        reg.register(InputTextCapability())
        reg.register(SwipeCapability())
        reg.register(LaunchAppCapability())
        reg.register(GlobalActionCapability("back", AccessibilityService.GLOBAL_ACTION_BACK, "back"))
        reg.register(GlobalActionCapability("home", AccessibilityService.GLOBAL_ACTION_HOME, "home"))
        reg.register(GlobalActionCapability("recents", AccessibilityService.GLOBAL_ACTION_RECENTS, "recents"))
        reg.register(WaitUiCapability())
        reg.register(GetUiTreeCapability())
        reg.register(ScreenshotCapability())
        reg.register(ObserveCapability())
        reg.register(GetStateCapability())
        reg.register(SetBrightnessCapability())
        reg.register(SetVolumeCapability())
        reg.register(MakeCallCapability())
        reg.register(SendSmsCapability())
        reg.register(CollectListCapability())
        return reg
    }
}

/**
 * Old action name → capability id. Identity mapping for all 17 — retained so the
 * legacy single-action path (phone_control invoke) keeps working unchanged (Task 10
 * retirement trigger).
 */
object CapabilityMapping {
    private val IDS = setOf(
        "tap", "input_text", "swipe", "launch_app", "back", "home", "recents",
        "wait_ui", "get_ui_tree", "screenshot", "observe", "get_state",
        "set_brightness", "set_volume", "make_call", "send_sms", "collect_list"
    )

    fun toCapabilityId(action: String): String? = if (action in IDS) action else null

    fun isKnown(action: String): Boolean = action in IDS

    fun all(): Set<String> = IDS
}
