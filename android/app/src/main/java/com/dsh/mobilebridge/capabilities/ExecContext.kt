// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities

import android.content.Context
import com.dsh.mobilebridge.AccessibilityServiceImpl

/**
 * Runtime context handed to probe/execute. Carries the Android Context and the
 * live AccessibilityService (both nullable so JVM unit tests can build a bare
 * ExecContext without an Android runtime). Also carries an injectable deviceSdk
 * so SDK-gated probe tests don't need a real device.
 */
data class ExecContext(
    val androidContext: Context? = null,
    val service: AccessibilityServiceImpl? = null,
    val deviceSdk: Int = 29,
    /** 设备能力画像（任务 9）：失败时据此给降级路径提示；单测可留空。 */
    val profile: DeviceCapabilityProfile? = null
)
