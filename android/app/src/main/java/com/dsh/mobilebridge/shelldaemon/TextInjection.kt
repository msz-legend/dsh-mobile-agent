// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
package com.dsh.mobilebridge.shelldaemon

/**
 * 文本注入三级降级（AC3.2）：
 *
 * 0 级 KeyCharacterMap 合成整串按键；
 * 1 级 剪贴板 + 粘贴快捷键；
 * 2 级 逐字符 keyevent（结果里的 chars 是实际注入的字符数）。
 *
 * 后端一律经 [InputBackend] 抽象，真机实现单独放在 *Android*.kt，单测用 fake 记录调用顺序。
 */
class TextInjection(
    private val backend: InputBackend,
) {
    fun type(
        displayId: Int,
        text: String,
    ): JsonValue {
        // 空串直接短路，不触碰任何后端（避免真机上剪贴板被空文本污染）。
        if (text.isEmpty()) {
            return jsonObj(
                "ok" to jsonBool(true),
                "fallback" to jsonInt(0),
                "chars" to jsonInt(0),
            )
        }

        // 0 级：KeyCharacterMap 一次合成整串文本。
        if (backend.typeViaKeyCharacterMap(displayId, text)) {
            return okResult(0, text.length)
        }

        // 1 级：剪贴板 + 粘贴快捷键。
        if (backend.typeViaClipboard(displayId, text)) {
            return okResult(1, text.length)
        }

        // 2 级：逐字符 keyevent；返回 0 表示三级全失败。
        val typed = backend.typeViaPerCharKeyEvents(displayId, text)
        if (typed == 0) {
            throw RpcException(
                RpcErrors.DISPLAY_ERROR,
                "display_error",
                "text injection failed: all three strategies failed",
            )
        }

        return okResult(2, typed)
    }

    private fun okResult(
        level: Int,
        chars: Int,
    ): JsonValue =
        jsonObj(
            "ok" to jsonBool(true),
            "fallback" to jsonInt(level),
            "chars" to jsonInt(chars),
        )
}
