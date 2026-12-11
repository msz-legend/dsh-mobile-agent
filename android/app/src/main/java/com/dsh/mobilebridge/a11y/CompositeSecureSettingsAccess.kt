// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

/**
 * 先走 primary（App 直写 Settings.Secure），无权限或失败时落 secondary（自连 ADB shell 借权）。
 *
 * 语义要点：
 * - canWrite = 任一腿可写即 true——只要有一条通道能写，keeper 就不该报 NeedPermission；
 * - 读路径按 canWrite 选腿：primary 有权限就用 primary 的读数，避免两条通道偶发不一致；
 *   primary 返回**空集**是合法读数（用户真把服务全关了），不回退；
 *   primary 返回 null（读失败）或抛异常才回退 secondary；两腿都失败 → null；
 * - 写路径：primary 有权限先试 primary，写失败（或没权限）再 secondary，两腿全败才 false；
 * - 任何一腿抛异常都在本类收敛（false / null / 跳过该腿），保证接口「实现不抛」的契约
 *   不依赖两腿实现自身的自律。
 */
class CompositeSecureSettingsAccess(
    private val primary: SecureSettingsAccess,
    private val secondary: SecureSettingsAccess,
) : SecureSettingsAccess {

    override fun canWrite(): Boolean = canWrite(primary) || canWrite(secondary)

    override fun enabledServices(): Set<String>? {
        if (canWrite(primary)) {
            // null = 该腿读失败（返回 null 或抛异常），换腿；空集是合法读数，直接采用。
            val viaPrimary = runCatching { primary.enabledServices() }.getOrNull()
            if (viaPrimary != null) return viaPrimary
        }
        return runCatching { secondary.enabledServices() }.getOrNull()
    }

    override fun setEnabledServices(services: Set<String>): Boolean {
        if (canWrite(primary) && write(primary, services)) return true
        if (canWrite(secondary) && write(secondary, services)) return true
        return false
    }

    private fun canWrite(access: SecureSettingsAccess): Boolean =
        runCatching { access.canWrite() }.getOrDefault(false)

    private fun write(access: SecureSettingsAccess, services: Set<String>): Boolean =
        runCatching { access.setEnabledServices(services) }.getOrDefault(false)
}
