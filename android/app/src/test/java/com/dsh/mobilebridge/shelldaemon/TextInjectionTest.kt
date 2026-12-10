// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * 记录调用顺序的假后端：三级策略各自可配置成功与否。
 * 调用记录用字符串编码为 "kcm:<displayId>:<text>" / "clip:<displayId>:<text>" / "key:<displayId>:<text>"。
 */
private class FakeInputBackend(
    private val kcmResult: Boolean = false,
    private val clipResult: Boolean = false,
    private val perCharResult: Int = 0,
) : InputBackend {
    val calls: MutableList<String> = mutableListOf()

    override fun injectMotion(
        displayId: Int,
        action: Int,
        x: Float,
        y: Float,
        downTimeMillis: Long,
        eventTimeMillis: Long,
    ): Boolean {
        calls.add("motion:$displayId")
        return true
    }

    override fun injectKey(
        displayId: Int,
        keyCode: Int,
        metaState: Int,
    ): Boolean {
        calls.add("key:$displayId:$keyCode")
        return true
    }

    override fun typeViaKeyCharacterMap(
        displayId: Int,
        text: String,
    ): Boolean {
        calls.add("kcm:$displayId:$text")
        return kcmResult
    }

    override fun typeViaClipboard(
        displayId: Int,
        text: String,
    ): Boolean {
        calls.add("clip:$displayId:$text")
        return clipResult
    }

    override fun typeViaPerCharKeyEvents(
        displayId: Int,
        text: String,
    ): Int {
        calls.add("perchar:$displayId:$text")
        return perCharResult
    }
}

class TextInjectionTest {
    private fun resultOk(result: JsonValue): JsonValue.Obj = result as JsonValue.Obj

    // ---- 空串短路：不调用任何后端 ----
    @Test
    fun `empty text short circuits without touching backend`() {
        val backend = FakeInputBackend(kcmResult = true, clipResult = true, perCharResult = 99)
        val result = resultOk(TextInjection(backend).type(5, ""))
        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("fallback"))
        assertEquals(0, result.int("chars"))
        assertEquals(0, backend.calls.size)
    }

    // ---- 0 级成功：1、2 级不应被调用 ----
    @Test
    fun `level 0 success stops the fallback chain`() {
        val backend = FakeInputBackend(kcmResult = true, clipResult = true, perCharResult = 99)
        val result = resultOk(TextInjection(backend).type(7, "hello"))
        assertEquals(true, result.bool("ok"))
        assertEquals(0, result.int("fallback"))
        assertEquals(5, result.int("chars"))
        assertEquals(listOf("kcm:7:hello"), backend.calls)
    }

    // ---- 0 级失败、1 级成功 ----
    @Test
    fun `level 1 success when kcm fails`() {
        val backend = FakeInputBackend(kcmResult = false, clipResult = true, perCharResult = 99)
        val result = resultOk(TextInjection(backend).type(3, "abc"))
        assertEquals(true, result.bool("ok"))
        assertEquals(1, result.int("fallback"))
        assertEquals(3, result.int("chars"))
        assertEquals(listOf("kcm:3:abc", "clip:3:abc"), backend.calls)
    }

    // ---- 0/1 级失败、2 级成功且 n > 0 ----
    @Test
    fun `level 2 success reports injected char count`() {
        val backend = FakeInputBackend(kcmResult = false, clipResult = false, perCharResult = 2)
        val result = resultOk(TextInjection(backend).type(9, "abcd"))
        assertEquals(true, result.bool("ok"))
        assertEquals(2, result.int("fallback"))
        assertEquals(2, result.int("chars"))
        assertEquals(listOf("kcm:9:abcd", "clip:9:abcd", "perchar:9:abcd"), backend.calls)
    }

    // ---- 三级全失败：抛 DISPLAY_ERROR ----
    @Test
    fun `all three strategies failing throws display error`() {
        val backend = FakeInputBackend(kcmResult = false, clipResult = false, perCharResult = 0)
        try {
            TextInjection(backend).type(11, "xyz")
            fail("expected RpcException")
        } catch (error: RpcException) {
            assertEquals(RpcErrors.DISPLAY_ERROR, error.code)
            assertEquals("display_error", error.name)
            assertEquals(
                "text injection failed: all three strategies failed",
                error.message,
            )
        }
        assertEquals(listOf("kcm:11:xyz", "clip:11:xyz", "perchar:11:xyz"), backend.calls)
    }

    // ---- 多字符文本：chars 等于实际字符数（含空白与代理对按 length 计）----
    @Test
    fun `chars reflects text length for multi character input`() {
        val text = "a b\tc"
        val backend = FakeInputBackend(kcmResult = true)
        val result = resultOk(TextInjection(backend).type(4, text))
        assertEquals(text.length, result.int("chars"))
        assertEquals(0, result.int("fallback"))
        assertEquals(listOf("kcm:4:$text"), backend.calls)
    }

    // ---- 逐字符降级时实际注入数可能小于文本长度 ----
    @Test
    fun `level 2 reports actual injected count not text length`() {
        val backend = FakeInputBackend(kcmResult = false, clipResult = false, perCharResult = 3)
        val result = resultOk(TextInjection(backend).type(2, "abcdef"))
        assertEquals(3, result.int("chars"))
        assertEquals(2, result.int("fallback"))
        assertTrue((result["chars"] as JsonValue.Num).raw == "3")
    }
}
