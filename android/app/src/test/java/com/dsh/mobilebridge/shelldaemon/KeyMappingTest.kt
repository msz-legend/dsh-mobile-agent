// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class KeyMappingTest {
    // ---- 常见键名命中 ----
    @Test
    fun `common key names resolve to aosp keycodes`() {
        assertEquals(3, KeyCodes.resolve("home"))
        assertEquals(66, KeyCodes.resolve("enter"))
        assertEquals(20, KeyCodes.resolve("dpad_down"))
        assertEquals(26, KeyCodes.resolve("power"))
        assertEquals(187, KeyCodes.resolve("app_switch"))
        assertEquals(122, KeyCodes.resolve("move_home"))
        assertEquals(123, KeyCodes.resolve("move_end"))
    }

    // ---- 大小写混合 + 空白 trim ----
    @Test
    fun `mapping is case insensitive and trims whitespace`() {
        assertEquals(3, KeyCodes.resolve("HOME"))
        assertEquals(20, KeyCodes.resolve("Dpad_Down"))
        assertEquals(62, KeyCodes.resolve("  Space  "))
    }

    // ---- 别名（back/return、esc、delete）----
    @Test
    fun `aliases map to canonical keys`() {
        assertEquals(4, KeyCodes.resolve("back"))
        assertEquals(4, KeyCodes.resolve("return"))
        assertEquals(111, KeyCodes.resolve("esc"))
        assertEquals(67, KeyCodes.resolve("delete"))
        assertEquals(67, KeyCodes.resolve("DEL"))
    }

    // ---- 数字字符串直接当 keycode ----
    @Test
    fun `decimal strings resolve as raw keycodes`() {
        assertEquals(4, KeyCodes.resolve("4"))
        assertEquals(66, KeyCodes.resolve(" 66 "))
        assertEquals(62, KeyCodes.resolve("062"))
    }

    // ---- 字母键位表 A=29 逐个递增 ----
    @Test
    fun `letters follow aosp ordering`() {
        assertEquals(29, KeyCodes.resolve("A"))
        assertEquals(54, KeyCodes.resolve("z"))
        assertEquals(30, KeyCodes.resolve("b"))
        // 注意："0".."9" 是纯数字字符串，按 keycode 字面量优先解释，因此命中 0..9 而非 7..16。
        assertEquals(0, KeyCodes.resolve("0"))
        assertEquals(9, KeyCodes.resolve("9"))
    }

    // ---- 未知/非法输入返回 null ----
    @Test
    fun `unknown names and invalid numbers return null`() {
        assertNull(KeyCodes.resolve(""))
        assertNull(KeyCodes.resolve("   "))
        assertNull(KeyCodes.resolve("unknown"))
        assertNull(KeyCodes.resolve("-1"))
        assertNull(KeyCodes.resolve("999"))
    }
}
