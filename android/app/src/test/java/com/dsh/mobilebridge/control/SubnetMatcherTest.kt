// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * B1 网段感知选路的纯逻辑测试。
 *
 * 根因场景（zhengyuanyuan1）：手机在 192.168.1.23 的别人家 WiFi，
 * LAN 通道指向 PC 内网地址 192.168.0.105 —— 跨网段必须直接判死，
 * 跳过注定超时的 TCP 探测。
 */
class SubnetMatcherTest {

    @Test
    fun sameSubnet_sameSlash24_returnsTrue() {
        // 手机和 PC 都在 TP-LINK_5G_E675 (192.168.0.0/24)
        assertEquals(true, SubnetMatcher.sameSubnet("192.168.0.110", "192.168.0.105"))
    }

    @Test
    fun sameSubnet_crossSlash24_returnsFalse() {
        // zhengyuanyuan1 场景：手机 192.168.1.x，PC 192.168.0.105
        assertEquals(false, SubnetMatcher.sameSubnet("192.168.1.23", "192.168.0.105"))
    }

    @Test
    fun sameSubnet_phoneIpMissing_returnsNull_fallbackToProbe() {
        assertNull(SubnetMatcher.sameSubnet(null, "192.168.0.105"))
        assertNull(SubnetMatcher.sameSubnet("", "192.168.0.105"))
    }

    @Test
    fun sameSubnet_lanHostIsDomain_returnsNull_fallbackToProbe() {
        assertNull(SubnetMatcher.sameSubnet("192.168.0.110", "dsh.example.com"))
    }

    @Test
    fun sameSubnet_invalidIp_returnsNull() {
        assertNull(SubnetMatcher.sameSubnet("999.1.2.3", "192.168.0.105"))
        assertNull(SubnetMatcher.sameSubnet("192.168.0", "192.168.0.105"))
    }

    @Test
    fun sameSubnet_customPrefix_slash16() {
        // /16 下 192.168.1.x 与 192.168.0.x 同网段
        assertEquals(true, SubnetMatcher.sameSubnet("192.168.1.23", "192.168.0.105", 16))
        assertEquals(false, SubnetMatcher.sameSubnet("10.0.0.1", "192.168.0.105", 16))
    }

    @Test
    fun parseIpv4_valid() {
        // 192.168.0.105：0xC0A80069 超出 Int 范围，改用移位表达式构造期望值（同为 Int）
        assertEquals(192 shl 24 or (168 shl 16) or 105, SubnetMatcher.parseIpv4("192.168.0.105"))
        assertEquals(0, SubnetMatcher.parseIpv4("0.0.0.0"))
    }

    @Test
    fun parseIpv4_invalid() {
        assertNull(SubnetMatcher.parseIpv4(null))
        assertNull(SubnetMatcher.parseIpv4("abc"))
        assertNull(SubnetMatcher.parseIpv4("1.2.3.4.5"))
        assertNull(SubnetMatcher.parseIpv4("1.2.3.256"))
    }

    @Test
    fun hostOf_extractsHostFromUrls() {
        assertEquals("192.168.0.105", SubnetMatcher.hostOf("http://192.168.0.105:8787"))
        assertEquals("192.168.0.105", SubnetMatcher.hostOf("https://192.168.0.105"))
        assertEquals("dsh.example.com", SubnetMatcher.hostOf("https://dsh.example.com/plugins/x"))
        assertEquals("192.168.0.105", SubnetMatcher.hostOf("192.168.0.105:8787"))
    }

    @Test
    fun hostOf_invalid() {
        assertNull(SubnetMatcher.hostOf(null))
        assertNull(SubnetMatcher.hostOf(""))
    }
}

/** B4 事件日志环形缓冲。 */
class EventJournalTest {

    @Test
    fun record_and_dump_keepsOrder() {
        EventJournal.clear()
        EventJournal.record("net-change", "transport=wifi")
        EventJournal.record("route", "cross-subnet skip lan probe")
        val dump = EventJournal.dump()
        val lines = dump.split("\n")
        assertTrue(lines.size >= 2)
        assertTrue(lines[0].contains("net-change"))
        assertTrue(lines[1].contains("route"))
        assertTrue(lines[0].contains(Regex("\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2} ")))
    }

    @Test
    fun record_detailBlank_noTrailingColon() {
        EventJournal.clear()
        EventJournal.record("ws-connected")
        assertFalse(EventJournal.dump().contains(": "))
    }

    @Test
    fun ringBuffer_capsAtMax() {
        EventJournal.clear()
        // MAX_EVENTS 是私有常量 200：写 250 条应只留最后 200 条
        repeat(250) { EventJournal.record("e$it") }
        assertEquals(200, EventJournal.size())
        assertTrue(EventJournal.dump().contains("e249"))
        assertFalse(EventJournal.dump().contains("e0 "))
    }

    @Test
    fun clear_empties() {
        EventJournal.record("x")
        EventJournal.clear()
        assertEquals(0, EventJournal.size())
        assertEquals("", EventJournal.dump())
    }
}
