// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.a11y

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * CompositeSecureSettingsAccess 的 JVM 单测：直写腿 / 借道腿用 fake 扮演，
 * 验证「能写优先 primary、primary 失败或无权限落 secondary、异常不往外抛」三条选路。
 */
class CompositeSecureSettingsAccessTest {

    /** 可控 fake 腿：授权位、当前列表、写失败、可分别注入异常；记录读写调用次数。 */
    private class Fake(
        var granted: Boolean,
        var services: Set<String> = emptySet(),
        var writeFails: Boolean = false,
        var throwCanWrite: Boolean = false,
        var throwRead: Boolean = false,
        var readFails: Boolean = false,
        var throwWrite: Boolean = false,
    ) : SecureSettingsAccess {
        val writes = mutableListOf<Set<String>>()
        var reads = 0

        override fun canWrite(): Boolean {
            if (throwCanWrite) error("canWrite boom")
            return granted
        }

        override fun enabledServices(): Set<String>? {
            if (throwRead) error("read boom")
            reads++
            // null = 读失败（新接口语义）；空集 = 确认真空，二者由不同开关扮演。
            return if (readFails) null else services
        }

        override fun setEnabledServices(services: Set<String>): Boolean {
            if (throwWrite) error("write boom")
            writes += services
            if (writeFails) return false
            this.services = services
            return true
        }
    }

    private val alpha = setOf("com.a/com.a.A")
    private val beta = setOf("com.b/com.b.B")

    @Test
    fun `canWrite is true when either leg allows writing`() {
        assertTrue(CompositeSecureSettingsAccess(Fake(true), Fake(false)).canWrite())
        assertTrue(CompositeSecureSettingsAccess(Fake(false), Fake(true)).canWrite())
        assertFalse(CompositeSecureSettingsAccess(Fake(false), Fake(false)).canWrite())
    }

    @Test
    fun `read prefers primary when it is granted and does not touch secondary`() {
        val primary = Fake(true, alpha)
        val secondary = Fake(true, beta)
        assertEquals(alpha, CompositeSecureSettingsAccess(primary, secondary).enabledServices())
        assertEquals(0, secondary.reads)
    }

    @Test
    fun `legitimately empty primary read does not fall through to secondary`() {
        // 用户真把所有无障碍服务关了：空集是合法读数，回退会掩盖真实状态。
        val primary = Fake(true, emptySet())
        val secondary = Fake(true, beta)
        assertEquals(emptySet(), CompositeSecureSettingsAccess(primary, secondary).enabledServices())
        assertEquals(0, secondary.reads)
    }

    @Test
    fun `read falls to secondary when primary lacks permission`() {
        val primary = Fake(false, alpha)
        val secondary = Fake(true, beta)
        assertEquals(beta, CompositeSecureSettingsAccess(primary, secondary).enabledServices())
        assertEquals(0, primary.reads)
    }

    @Test
    fun `read falls to secondary when primary throws despite claiming canWrite`() {
        val primary = Fake(true, alpha, throwRead = true)
        val secondary = Fake(true, beta)
        assertEquals(beta, CompositeSecureSettingsAccess(primary, secondary).enabledServices())
    }

    @Test
    fun `read falls to secondary when primary returns null read-failure`() {
        // 返回 null（非异常）的读失败同样换腿——通道挂了要试另一条，而不是放弃。
        val primary = Fake(true, alpha, readFails = true)
        val secondary = Fake(true, beta)
        assertEquals(beta, CompositeSecureSettingsAccess(primary, secondary).enabledServices())
    }

    @Test
    fun `write uses primary and leaves secondary untouched`() {
        val primary = Fake(true)
        val secondary = Fake(true)
        assertTrue(CompositeSecureSettingsAccess(primary, secondary).setEnabledServices(alpha))
        assertEquals(listOf(alpha), primary.writes)
        assertEquals(0, secondary.writes.size)
    }

    @Test
    fun `write routes to secondary when primary lacks permission`() {
        val primary = Fake(false)
        val secondary = Fake(true)
        assertTrue(CompositeSecureSettingsAccess(primary, secondary).setEnabledServices(alpha))
        assertEquals(0, primary.writes.size)
        assertEquals(listOf(alpha), secondary.writes)
    }

    @Test
    fun `write falls back to secondary when granted primary fails`() {
        val primary = Fake(true, writeFails = true)
        val secondary = Fake(true)
        assertTrue(CompositeSecureSettingsAccess(primary, secondary).setEnabledServices(alpha))
        assertEquals(listOf(alpha), primary.writes)
        assertEquals(listOf(alpha), secondary.writes)
    }

    @Test
    fun `write returns false when both legs fail`() {
        val primary = Fake(true, writeFails = true)
        val secondary = Fake(true, writeFails = true)
        assertFalse(CompositeSecureSettingsAccess(primary, secondary).setEnabledServices(alpha))
        assertEquals(listOf(alpha), primary.writes)
        assertEquals(listOf(alpha), secondary.writes)
    }

    @Test
    fun `write skips a leg that cannot write even if primary threw`() {
        val primary = Fake(true, throwWrite = true)
        val secondary = Fake(false)
        assertFalse(CompositeSecureSettingsAccess(primary, secondary).setEnabledServices(alpha))
        assertEquals(0, secondary.writes.size)
    }

    @Test
    fun `exception in the only remaining leg converges to false`() {
        val primary = Fake(true, throwCanWrite = true) // 自称异常 → 视作不可写
        val secondary = Fake(false)
        val composite = CompositeSecureSettingsAccess(primary, secondary)
        assertFalse(composite.canWrite())
        assertFalse(composite.setEnabledServices(alpha))
        assertEquals(0, primary.writes.size)
        assertEquals(0, secondary.writes.size)
    }

    @Test
    fun `all legs failing still reads null without propagating`() {
        val primary = Fake(true, throwCanWrite = true, throwRead = true)
        val secondary = Fake(true, throwRead = true)
        // primary.canWrite 抛 → 判不可写；secondary.canWrite=true 但读也抛 → 收敛为 null（读失败）。
        val composite = CompositeSecureSettingsAccess(primary, secondary)
        assertNull(composite.enabledServices())
    }
}
