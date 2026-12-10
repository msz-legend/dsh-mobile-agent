// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * VirtualDisplayManager 纯逻辑单测：用 fake DisplayBackend 记录调用序列，
 * 不构造任何 android.* 对象（可跑在 mockable android.jar 上）。
 */
class VirtualDisplayManagerTest {
    /** 可按需抛异常的 fake；createCalls 记录 1=hidden flags、0=基础 flags。 */
    private class FakeBackend(
        var hiddenError: Exception? = null,
        var baseError: Exception? = null,
    ) : DisplayBackend {
        val createCalls: MutableList<Int> = mutableListOf()
        val released: MutableList<Int> = mutableListOf()
        private var nextId = 3
        private val created: MutableList<DisplayInfo> = mutableListOf()

        override fun create(
            width: Int,
            height: Int,
            dpi: Int,
            useHiddenFlags: Boolean,
        ): DisplayInfo {
            createCalls.add(if (useHiddenFlags) 1 else 0)
            if (useHiddenFlags) {
                hiddenError?.let { throw it }
            } else {
                baseError?.let { throw it }
            }
            val info =
                DisplayInfo(
                    id = nextId++,
                    width = width,
                    height = height,
                    dpi = dpi,
                    flags = if (useHiddenFlags) 0x1 or 0x80 else 0x1,
                    degraded = !useHiddenFlags,
                )
            created.add(info)
            return info
        }

        override fun list(): List<DisplayInfo> = created.toList()

        override fun release(id: Int): Boolean {
            released.add(id)
            created.removeAll { it.id == id }
            return true
        }
    }

    // ---- AC2.1 第一级：hidden flags 首次成功就不重试 ----
    @Test
    fun `hidden flags success does not retry with base flags`() {
        val backend = FakeBackend()
        val manager = VirtualDisplayManager(backend) { "fp-1" }

        val info = manager.create(720, 1600, 420)

        assertEquals(listOf(1), backend.createCalls)
        assertFalse(info.degraded)
        assertEquals(720, info.width)
        assertEquals(1600, info.height)
        assertEquals(420, info.dpi)
    }

    // ---- AC2.1 第二级：hidden 抛异常 → 基础 flags 成功且 degraded=true ----
    @Test
    fun `base flags fallback marks display degraded`() {
        val backend = FakeBackend(hiddenError = IllegalStateException("hidden flags unavailable"))
        val manager = VirtualDisplayManager(backend) { "fp-2" }

        val info = manager.create(1080, 2400, 400)

        assertEquals(listOf(1, 0), backend.createCalls)
        assertTrue(info.degraded)
        assertEquals(1080, info.width)
        assertEquals(2400, info.height)
    }

    // ---- AC2.2 第三级：hidden + 基础都失败 → rom_check_failed + fingerprint ----
    @Test
    fun `both attempts failing returns rom_check_failed with fingerprint`() {
        val backend =
            FakeBackend(
                hiddenError = IllegalStateException("hidden flags unavailable"),
                baseError = IllegalArgumentException("display creation rejected"),
            )
        val manager = VirtualDisplayManager(backend) { "test-fingerprint" }

        val error =
            try {
                manager.create(720, 1600, 420)
                fail("expected RpcException")
                null
            } catch (thrown: RpcException) {
                thrown
            }

        assertNotNull(error)
        assertEquals(RpcErrors.ROM_CHECK_FAILED, error!!.code)
        assertEquals("rom_check_failed", error.name)
        val data = error.data as JsonValue.Obj
        assertEquals("test-fingerprint", data.string("fingerprint"))
    }

    // ---- resolve(null) 懒创建默认屏且只创建一次 ----
    @Test
    fun `resolve null lazily creates one default display`() {
        val backend = FakeBackend()
        val manager = VirtualDisplayManager(backend) { "fp-4" }

        val first = manager.resolve(null)
        val second = manager.resolve(null)

        assertEquals(VirtualDisplayManager.DEFAULT_WIDTH, first.width)
        assertEquals(VirtualDisplayManager.DEFAULT_HEIGHT, first.height)
        assertEquals(VirtualDisplayManager.DEFAULT_DPI, first.dpi)
        assertEquals(first.id, second.id)
        assertEquals(listOf(1), backend.createCalls)
        assertTrue(manager.list().size == 1)
    }

    // ---- resolve(未知 id) → display_error + available ----
    @Test
    fun `resolve unknown display returns display_error with available ids`() {
        val backend = FakeBackend()
        val manager = VirtualDisplayManager(backend) { "fp-5" }
        val known = manager.create(720, 1600, 420)

        val error =
            try {
                manager.resolve(999)
                fail("expected RpcException")
                null
            } catch (thrown: RpcException) {
                thrown
            }

        assertNotNull(error)
        assertEquals(RpcErrors.DISPLAY_ERROR, error!!.code)
        assertEquals("display_error", error.name)
        assertTrue(error.message!!.contains("999"))

        val data = error.data as JsonValue.Obj
        val available = data["available"] as JsonValue.Arr
        assertEquals(1, available.size)
        assertEquals(known.id, (available.items[0] as JsonValue.Num).toIntOrNull())
    }

    // ---- list() 反映已创建的屏 ----
    @Test
    fun `list reflects every created display`() {
        val backend = FakeBackend()
        val manager = VirtualDisplayManager(backend) { "fp-6" }

        val a = manager.create(720, 1600, 420)
        val b = manager.create(1080, 2400, 400)

        val listed = manager.list()
        assertEquals(2, listed.size)
        assertEquals(listOf(a.id, b.id), listed.map { it.id })
        assertEquals(listOf(1, 1), backend.createCalls)
    }

    // ---- releaseAll 释放所有屏并清空默认屏缓存 ----
    @Test
    fun `releaseAll releases everything and clears default display`() {
        val backend = FakeBackend()
        val manager = VirtualDisplayManager(backend) { "fp-7" }

        val first = manager.create(720, 1600, 420)
        val second = manager.ensureDefault()

        manager.releaseAll()

        assertTrue(manager.list().isEmpty())
        assertEquals(listOf(first.id, second.id), backend.released)

        val recreated = manager.resolve(null)
        assertEquals(listOf(1, 1, 1), backend.createCalls)
        assertNotNull(recreated)
    }
}
