// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 键名 → AOSP keycode 映射（纯逻辑，**不许** import android.view.KeyEvent）。
 *
 * 单测跑在 mockable android.jar 上，KeyEvent 的方法会抛 "Stub!"，因此这里的数值全部硬编码。
 * 数值来源：android.view.KeyEvent 的 KEYCODE_* 常量（AOSP 长期稳定）。
 */
object KeyCodes {
    /** 允许通过十进制字符串注入的 keycode 上界（0xFF；覆盖 AOSP 常规按键区）。 */
    private const val MAX_KEY_CODE = 0xFF

    /** 精确名称映射（key 一律小写，查询前会 toLowerCase）。 */
    private val names: Map<String, Int> =
        buildMap {
            // 导航/编辑键
            put("home", 3)
            put("back", 4)
            put("enter", 66)
            put("dpad_up", 19)
            put("dpad_down", 20)
            put("dpad_left", 21)
            put("dpad_right", 22)
            put("space", 62)
            put("tab", 61)
            put("escape", 111)
            put("del", 67)
            put("volume_up", 24)
            put("volume_down", 25)
            put("power", 26)
            put("menu", 82)
            put("app_switch", 187)
            put("move_home", 122)
            put("move_end", 123)

            // 常见别名：return → BACK，esc → ESCAPE，delete → DEL
            put("return", 4)
            put("esc", 111)
            put("delete", 67)

            // 数字键 0-9 → 7..16
            for (digit in 0..9) put(digit.toString(), 7 + digit)

            // 字母 A-Z → 29..54（A=29，逐个递增）
            for (index in 0 until 26) {
                put(('a' + index).toString(), 29 + index)
            }
        }

    /**
     * 解析键名：
     * - 大小写不敏感，前后空白会被 trim；
     * - 接受十进制数字字符串（"4" → BACK）；
     * - 空串、未知名称、负数或超范围数字一律返回 null。
     */
    fun resolve(name: String): Int? {
        val key = name.trim().lowercase()
        if (key.isEmpty()) return null

        // 纯数字按 keycode 字面量解释；"123abc" 之类不算数字，继续查名称表。
        val numeric = key.toIntOrNull()
        if (numeric != null) {
            return if (numeric in 0..MAX_KEY_CODE) numeric else null
        }

        return names[key]
    }
}
