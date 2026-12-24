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

    @Test
    fun systemKindCarriesSessionTagSoConcurrentSettlementsDoNotOverwrite() {
        // 真机验收 P1：审批超时结算通知固定落槽 2101，两个会话同时结算时
        // (tag=null,id=2101) 会后到覆盖先到。system 段带 sessionId tag 后，
        // 系统按 (tag,id) 去重 —— 不同会话并存，同会话仍是后到覆盖（期望）。
        assertEquals("session-a", PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "session-a"))
        assertEquals("session-a", PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "  session-a  "))
        // 同槽同 tag 的两个会话通知是两条独立通知；(slot,tag) 组合必须不同。
        val slotA = PhoneNotify.slotOf(PhoneNotify.KIND_SYSTEM, 2101, "session-a")
        val slotB = PhoneNotify.slotOf(PhoneNotify.KIND_SYSTEM, 2101, "session-b")
        assertEquals(slotA, slotB) // 槽位仍是全局的 2101
        assertFalse(PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "session-a") ==
            PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "session-b"))
        // 同会话：槽与 tag 都相同 → 后到覆盖。
        assertEquals(PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "session-a"),
            PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "session-a"))
    }

    @Test
    fun nonSystemKindsNeverCarryTag() {
        // session/clarify 的 id 本就按会话派生；approval 保持同槽覆盖的防刷屏设计（B-5）。
        assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_SESSION, "session-a"))
        assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_CLARIFY, "session-a"))
        assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_APPROVAL, "session-a"))
        // system 无 sessionId（隧道事件等全局运维通知）→ 无 tag，保持纯 id 去重的旧行为。
        assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, null))
        assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_SYSTEM, "   "))
    }

    @Test
    fun cancelDerivesSameSlotAsShowForApprovalCards() {
        // PC 静默撤回审批卡片（notify cancel=true）必须命中 show() 用的同一 (tag, id)：
        // approval 段槽位 = 2500 + sessionId 稳定散列 mod 5，tag 恒为 null。
        // cancel 与 show 的推导函数是同一份 slotOf/tagOf，这里锁住等价性防回归。
        val sessionIds = listOf("e2e-purge-test", "e2e-purge-test2", "session-dual-a", "session-dual-b", null, "", "  ")
        for (sid in sessionIds) {
            val showSlot = PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null, sid)
            assertTrue(showSlot in PhoneNotify.APPROVAL_NOTIFICATION_ID until
                PhoneNotify.APPROVAL_NOTIFICATION_ID + PhoneNotify.MAX_APPROVAL_SLOTS)
            // cancel 用同一推导：槽位一致、tag 一致（均 null）→ NotificationManager.cancel 命中。
            assertEquals(showSlot, PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, null, sid))
            assertNull(PhoneNotify.tagOf(PhoneNotify.KIND_APPROVAL, sid))
        }
        // 显式 notificationId 时 cancel 也必须与 show 同槽。
        assertEquals(PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, 2503, "x"),
            PhoneNotify.slotOf(PhoneNotify.KIND_APPROVAL, 2503, "x"))
    }

    @Test
    fun approvalExtrasCarryAgentPageAndIdOnlyForApprovalNotifications() {
        // 审批通知点击直达个人智能体页对应审批；老 PC 不带 approvalId 时退回原有会话跳转。
        val extras = PhoneNotify.approvalExtras(PhoneNotify.KIND_APPROVAL, "  apr-123  ")
        assertEquals(PhoneNotify.AGENT_PAGE_APPROVAL, extras[PhoneNotify.EXTRA_AGENT_PAGE])
        assertEquals("apr-123", extras[PhoneNotify.EXTRA_APPROVAL_ID])
        assertTrue(PhoneNotify.approvalExtras(PhoneNotify.KIND_APPROVAL, null).isEmpty())
        assertTrue(PhoneNotify.approvalExtras(PhoneNotify.KIND_APPROVAL, "   ").isEmpty())
        assertTrue(PhoneNotify.approvalExtras(PhoneNotify.KIND_SESSION, "apr-123").isEmpty())
        assertTrue(PhoneNotify.approvalExtras(PhoneNotify.KIND_SYSTEM, "apr-123").isEmpty())
    }
}
