// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PC notify 帧（会话完成 / 需要澄清 / 工具审批）在手机端落成通知时的槽位与文案规则。
 */
class PhoneNotifyTest {
    @Test
    fun sessionNotificationUsesPcSlotSoLaterEventsReplaceTheSameCard() {
        assertEquals(4200001, PhoneNotify.slotOf(PhoneNotify.KIND_SESSION, 4_200_001))
        assertEquals(4200001, PhoneNotify.slotOf(PhoneNotify.KIND_CLARIFY, 4_200_001))
        assertEquals("会话", PhoneNotify.categoryOf(PhoneNotify.KIND_SESSION))
        assertFalse(PhoneNotify.isOngoing(PhoneNotify.KIND_SESSION, false))
    }

    @Test
    fun clarifyIsOngoingAndLabelled() {
        assertEquals("澄清", PhoneNotify.categoryOf(PhoneNotify.KIND_CLARIFY))
        assertTrue(PhoneNotify.isOngoing(PhoneNotify.KIND_CLARIFY, true))
    }

    @Test
    fun approvalSharesOneSlotAndStaysOnScreen() {
        assertEquals(PhoneNotify.APPROVAL_NOTIFICATION_ID, PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null))
        assertEquals("审批", PhoneNotify.categoryOf(PhoneNotify.KIND_APPROVAL))
        assertTrue(PhoneNotify.isOngoing(PhoneNotify.KIND_APPROVAL, true))
    }

    @Test
    fun missingOrInvalidNotificationIdFallsBackToDefault() {
        assertEquals(PhoneNotify.DEFAULT_ID, PhoneNotify.slotOf(PhoneNotify.KIND_SESSION, null))
        assertEquals(PhoneNotify.DEFAULT_ID, PhoneNotify.slotOf(PhoneNotify.KIND_SESSION, 0))
        assertEquals(PhoneNotify.DEFAULT_ID, PhoneNotify.slotOf(PhoneNotify.KIND_SESSION, -3))
    }

    @Test
    fun oversizedSlotIsClampedToPositiveInt() {
        assertEquals(Int.MAX_VALUE, PhoneNotify.slotOf(PhoneNotify.KIND_SESSION, Int.MAX_VALUE))
    }

    @Test
    fun sessionIdIsNormalizedForNotificationTap() {
        assertEquals("session-abc", PhoneNotify.normalizeSessionId("  session-abc  "))
        assertNull(PhoneNotify.normalizeSessionId("   "))
        assertNull(PhoneNotify.normalizeSessionId(null))
    }
}