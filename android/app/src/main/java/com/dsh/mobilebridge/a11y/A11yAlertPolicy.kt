// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

/**
 * B-7：判定哪些 keeper 结果属于「自动恢复死路」，需要用户可见告警（而不是只写 logcat）。
 *
 * 两条死路：NeedPermission（缺 WRITE_SECURE_SETTINGS，静默降级为不写）与
 * Skipped("max_attempts")（连续写失败 8 次到顶后停手）。纯逻辑，便于 JVM 单测。
 */
object A11yAlertPolicy {
    sealed class Reason {
        object NeedPermission : Reason()
        object MaxAttempts : Reason()
    }

    fun reasonOf(action: KeeperAction): Reason? =
        when (action) {
            is KeeperAction.NeedPermission -> Reason.NeedPermission
            is KeeperAction.Skipped ->
                if (action.reason == "max_attempts") Reason.MaxAttempts else null
            else -> null
        }

    /** 一天内去重：同一 epochDay 视为已告警过，防 2s 巡检刷屏骚扰。 */
    fun epochDayOf(nowMs: Long, dayMs: Long = 86_400_000L): Long = nowMs / dayMs

    fun sameDay(epochDayA: Long, epochDayB: Long): Boolean = epochDayA == epochDayB
}
