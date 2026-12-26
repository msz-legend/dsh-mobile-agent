// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * NotificationEventService 白名单与过滤策略的纯 JVM 用例。
 *
 * M1 验收「正文白名单」的 Android 侧证据：Service 上报哪些字段、
 * 哪些包附带正文，全部由 NotificationPolicy 的纯函数决定。
 */
class NotificationPolicyTest {
    private val alarmClock = "com.coloros.alarmclock"
    private val bridge = "com.dsh.mobilebridge"

    @Test
    fun `group summary is always dropped`() {
        assertTrue(NotificationPolicy.isGroupSummary(0x00000020))
        assertTrue(NotificationPolicy.isGroupSummary(0x00000020 or 0x1))
        assertFalse(NotificationPolicy.isGroupSummary(0))
        assertFalse(NotificationPolicy.isGroupSummary(0x2))
    }

    @Test
    fun `ongoing notification is dropped unless package whitelisted`() {
        assertTrue(NotificationPolicy.shouldDropOngoing(0x00000002, "com.example.app"))
        // 白名单包的 ongoing 通知（闹钟提醒等）保留。
        assertFalse(NotificationPolicy.shouldDropOngoing(0x00000002, alarmClock))
        assertFalse(NotificationPolicy.shouldDropOngoing(0x00000002, bridge))
        // 非 ongoing 通知不受白名单限制。
        assertFalse(NotificationPolicy.shouldDropOngoing(0, "com.example.app"))
        assertFalse(NotificationPolicy.shouldDropOngoing(0, null))
        // ongoing 且包名未知时丢弃。
        assertTrue(NotificationPolicy.shouldDropOngoing(0x00000002, null))
    }

    @Test
    fun `content only for whitelisted packages and posted state`() {
        assertTrue(NotificationPolicy.capturesContent(alarmClock))
        assertTrue(NotificationPolicy.capturesContent(bridge))
        assertFalse(NotificationPolicy.capturesContent("com.example.app"))
        assertFalse(NotificationPolicy.capturesContent(null))

        assertTrue(NotificationPolicy.contentAllowed("posted", alarmClock))
        // removed/active 只发元数据，即使包在白名单内。
        assertFalse(NotificationPolicy.contentAllowed("removed", alarmClock))
        assertFalse(NotificationPolicy.contentAllowed("active", alarmClock))
        // 白名单外的 posted 也不带正文。
        assertFalse(NotificationPolicy.contentAllowed("posted", "com.example.app"))
    }

    @Test
    fun `truncate respects max lengths and keeps short values`() {
        assertEquals("ab", NotificationPolicy.truncate("ab", 5))
        assertEquals(null, NotificationPolicy.truncate(null, 5))
        assertEquals("", NotificationPolicy.truncate("", 5))
        assertEquals(120, NotificationPolicy.truncate("x".repeat(500), NotificationPolicy.ID_MAX_LENGTH)!!.length)
        assertEquals(80, NotificationPolicy.truncate("c".repeat(500), NotificationPolicy.CHANNEL_MAX_LENGTH)!!.length)
        assertEquals(240, NotificationPolicy.truncate("t".repeat(500), NotificationPolicy.TITLE_MAX_LENGTH)!!.length)
        assertEquals(1000, NotificationPolicy.truncate("b".repeat(2000), NotificationPolicy.TEXT_MAX_LENGTH)!!.length)
    }

    @Test
    fun `sha256 prefix is stable 16 hex chars`() {
        val first = NotificationPolicy.sha256Prefix("闹钟：该起床了")
        val second = NotificationPolicy.sha256Prefix("闹钟：该起床了")
        assertEquals(first, second)
        assertEquals(16, first.length)
        assertTrue(first.all { it in '0'..'9' || it in 'a'..'f' })
        // 不同输入哈希不同，PC 侧用 (sourceId,eventId)+dedupeKey 去重依赖这一点。
        assertTrue(NotificationPolicy.sha256Prefix("另一条") != first)
    }

    @Test
    fun `flag constants keep android parity`() {
        // NotificationPolicy 是纯 JVM 对象，常量必须与 android.app.Notification 一致。
        assertEquals(0x00000002, NotificationPolicy.FLAG_ONGOING_EVENT)
        assertEquals(0x00000020, NotificationPolicy.FLAG_GROUP_SUMMARY)
    }

    @Test
    fun `dynamic content packages apply validated lists and keep protected package`() {
        val before = NotificationPolicy.contentPackages
        try {
            assertTrue(NotificationPolicy.updateContentPackages(listOf("com.taobao.idlefish")))
            assertTrue(NotificationPolicy.capturesContent("com.taobao.idlefish"))
            assertTrue(NotificationPolicy.contentAllowed("posted", "com.taobao.idlefish"))
            // 保底包强制保留。
            assertTrue(NotificationPolicy.capturesContent(bridge))
            assertTrue(NotificationPolicy.capturesContent(alarmClock) == false)

            // 非法输入 fail-closed：集合不变。
            val current = NotificationPolicy.contentPackages
            assertFalse(NotificationPolicy.updateContentPackages(emptyList()))
            assertFalse(NotificationPolicy.updateContentPackages(List(65) { "com.pkg.$it" }))
            assertFalse(NotificationPolicy.updateContentPackages(listOf("bad name")))
            assertFalse(NotificationPolicy.updateContentPackages(listOf("a".repeat(200))))
            assertEquals(current, NotificationPolicy.contentPackages)
        } finally {
            // 恢复默认，避免污染其它用例（object 单例跨用例共享）。
            NotificationPolicy.updateContentPackages(before.toList())
        }
    }

    @Test
    fun `parsePackagesJson fail closed on invalid input`() {
        assertEquals(null, NotificationConfigStore.parsePackagesJson(null))
        assertEquals(null, NotificationConfigStore.parsePackagesJson(""))
        assertEquals(null, NotificationConfigStore.parsePackagesJson("not-json"))
        assertEquals(null, NotificationConfigStore.parsePackagesJson("[]"))
        assertEquals(null, NotificationConfigStore.parsePackagesJson("""["bad pkg"]"""))
        assertEquals(null, NotificationConfigStore.parsePackagesJson("""[1,2]"""))
        val parsed = NotificationConfigStore.parsePackagesJson("""["com.taobao.idlefish","com.coloros.alarmclock"]""")
        assertEquals(listOf("com.taobao.idlefish", "com.coloros.alarmclock"), parsed)
    }
}
