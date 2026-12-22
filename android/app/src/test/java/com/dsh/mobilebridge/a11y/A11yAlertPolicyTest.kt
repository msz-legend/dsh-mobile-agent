// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** B-7：自动恢复死路判定与「一天一次」去重。 */
class A11yAlertPolicyTest {
    @Test
    fun needPermissionIsAlertWorthy() {
        assertEquals(A11yAlertPolicy.Reason.NeedPermission, A11yAlertPolicy.reasonOf(KeeperAction.NeedPermission))
    }

    @Test
    fun maxAttemptsSkipIsAlertWorthy() {
        assertEquals(
            A11yAlertPolicy.Reason.MaxAttempts,
            A11yAlertPolicy.reasonOf(KeeperAction.Skipped("max_attempts")),
        )
    }

    @Test
    fun otherSkipReasonsAreNotAlertWorthy() {
        assertNull(A11yAlertPolicy.reasonOf(KeeperAction.Skipped("cooldown")))
    }

    @Test
    fun epochDayBucketsByNaturalDay() {
        val day = 86_400_000L
        assertEquals(0L, A11yAlertPolicy.epochDayOf(0))
        assertEquals(0L, A11yAlertPolicy.epochDayOf(day - 1))
        assertEquals(1L, A11yAlertPolicy.epochDayOf(day))
        assertTrue(A11yAlertPolicy.sameDay(A11yAlertPolicy.epochDayOf(5 * day + 123), A11yAlertPolicy.epochDayOf(5 * day + 999_999)))
        assertFalse(A11yAlertPolicy.sameDay(A11yAlertPolicy.epochDayOf(5 * day + 123), A11yAlertPolicy.epochDayOf(6 * day)))
    }
}
