// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * 无障碍授权健康卡三态分类的纯 JVM 单测：零 Android 依赖，
 * 验证「升级清空授权」与「从未开启」「在列未绑定」三者可区分。
 */
class A11yAuthHealthTest {

    @Test
    fun `bound service is healthy regardless of settings listing`() {
        // ROM 延迟写入 Secure 字符串时（listed=false 但已绑定），不能误报授权被清空。
        assertEquals(A11yAuthHealth.State.BOUND, A11yAuthHealth.classify(true, true, true))
        assertEquals(A11yAuthHealth.State.BOUND, A11yAuthHealth.classify(false, true, false))
    }

    @Test
    fun `previously bound and now unlisted means wiped`() {
        // 曾成功绑定过（持久标记），现在启用列表里没有：系统升级/重置清空的典型症状。
        assertEquals(A11yAuthHealth.State.WIPED, A11yAuthHealth.classify(false, false, true))
    }

    @Test
    fun `listed but not bound means enabled-unbound`() {
        assertEquals(A11yAuthHealth.State.ENABLED_UNBOUND, A11yAuthHealth.classify(true, false, true))
        // 从未绑定但列表里已有（刚写入还没连上）也归为未绑定，而不是「从未开启」。
        assertEquals(A11yAuthHealth.State.ENABLED_UNBOUND, A11yAuthHealth.classify(true, false, false))
    }

    @Test
    fun `never listed and never bound means never enabled`() {
        assertEquals(A11yAuthHealth.State.NEVER_ENABLED, A11yAuthHealth.classify(false, false, false))
    }

    @Test
    fun `snapshot-based classify matches tuple overload`() {
        assertEquals(
            A11yAuthHealth.classify(listed = false, bound = false, everBound = true),
            A11yAuthHealth.classify(A11yAuthHealth.Snapshot(listed = false, bound = false, everBound = true)),
        )
    }

    @Test
    fun `only healthy state needs no user action`() {
        assertFalse(A11yAuthHealth.needsUserAction(A11yAuthHealth.State.BOUND))
        assertTrue(A11yAuthHealth.needsUserAction(A11yAuthHealth.State.WIPED))
        assertTrue(A11yAuthHealth.needsUserAction(A11yAuthHealth.State.ENABLED_UNBOUND))
        assertTrue(A11yAuthHealth.needsUserAction(A11yAuthHealth.State.NEVER_ENABLED))
    }
}
