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
    fun approvalSlotsAreStablePerSessionAndBounded() {
        // B-5：同一会话的审批永远落同一槽；不同会话最多展开 5 个槽，不再互相覆盖。
        val a1 = PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null, "session-a")
        val a2 = PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null, "session-a")
        assertEquals(a1, a2)
        val b = PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null, "session-b")
        val range = PhoneNotify.APPROVAL_NOTIFICATION_ID until
            PhoneNotify.APPROVAL_NOTIFICATION_ID + PhoneNotify.MAX_APPROVAL_SLOTS
        assertTrue(a1 in range)
        assertTrue(b in range)
        // PC 带 notificationId 时优先用 PC 的槽（完成通知替换等待通知）。
        assertEquals(4_242_424, PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, 4_242_424, "session-a"))
    }

    @Test
    fun systemKindGetsDedicatedSlotAndLabel() {
        // Slice C 审批超时结算（kind:'system'）：独立槽 2200，不挤占会话/审批，也不被它们覆盖。
        assertEquals(PhoneNotify.SYSTEM_NOTIFICATION_ID, PhoneNotify.slotOf(PhoneNotify.KIND_SYSTEM, null))
        assertEquals("系统", PhoneNotify.categoryOf(PhoneNotify.KIND_SYSTEM))
        assertTrue(PhoneNotify.SYSTEM_NOTIFICATION_ID !in
            PhoneNotify.APPROVAL_NOTIFICATION_ID until
            PhoneNotify.APPROVAL_NOTIFICATION_ID + PhoneNotify.MAX_APPROVAL_SLOTS)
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
