// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

/**
 * 一键配对深链解析（纯逻辑，无 Android 依赖，可单测）。
 *
 * 复盘：`android.net.Uri.getQueryParameter` 对层级式 URI
 * （`scheme://authority/path?a=1&b=2`）只认 authority 之前的部分，
 * `dshmobile://pair/?base=...&code=NNNNNN` 这种「参数挂在 authority 之后」的写法会
 * 把 `code` 解析成 null，手机端因此把一键二维码当成旧版纯地址码，扫码永远配不上对。
 * 这里不依赖 Uri：手工找到第一个 `?`，其后全部按 query 解析，三种形态都能覆盖：
 *   1) dshmobile://pair/?base=..&code=NNNNNN
 *   2) dshmobile:pair?base=..&code=NNNNNN
 *   3) https://host/.../pair?base=..&code=NNNNNN
 */
object PairingLinkValidator {

    const val CODE_PATTERN = "^\\d{6}$"

    data class Parsed(val base: String, val code: String)

    /**
     * @param raw 原始深链
     * @param decode 百分号解码函数（Android 侧传 Uri.decode 之外的自实现）
     * @return base 合法且 code 为 6 位数字时返回结果；否则 null（含旧版纯地址二维码）
     */
    fun parse(raw: String, decode: (String) -> String): Parsed? {
        val text = raw.trim()
        if (text.isEmpty()) return null
        val q = text.indexOf('?')
        val head = if (q >= 0) text.substring(0, q) else text
        // 必须是我们认识的三种入口之一，避免把任意链接当成配对请求。
        // P0-1：dshmobile 深链同样必须携带 pair 头（authority 为 pair 或路径以 /pair 结尾），
        // 否则任何 dshmobile://<任意内容>?base=..&code=.. 都会被当成配对请求处理。
        val scheme = head.substringBefore(':', "").lowercase()
        val rest = head.substringAfter(':', "")
        val isDeepScheme =
            scheme == "dshmobile" &&
            (rest.trimStart('/').substringBefore('/').substringBefore('?').equals("pair", ignoreCase = true) ||
                looksLikePairPath(head, decode))
        val isWebPair = (scheme == "http" || scheme == "https") && looksLikePairPath(head, decode)
        if (!isDeepScheme && !isWebPair) return null
        if (q < 0) return null

        var base: String? = null
        var code: String? = null
        for (pair in text.substring(q + 1).split('&')) {
            if (pair.isEmpty()) continue
            val key = decodeSafe(pair.substringBefore('='), decode)
            val value = decodeSafe(pair.substringAfter('=', ""), decode).trim()
            when (key) {
                "base" -> base = value
                "code" -> code = value
            }
        }
        val baseValue = base ?: return null
        val codeValue = code ?: return null
        if (!baseValue.startsWith("http://") && !baseValue.startsWith("https://")) return null
        if (!Regex(CODE_PATTERN).matches(codeValue)) return null
        return Parsed(base = baseValue, code = codeValue)
    }

    /** 旧版纯地址二维码：指向 /pair 但没有可用的 base+code，可给提示但不能自动配对。 */
    fun isLegacyPairUrl(raw: String): Boolean {
        val text = raw.trim()
        val q = text.indexOf('?')
        val head = if (q >= 0) text.substring(0, q) else text
        val scheme = head.substringBefore(':', "").lowercase()
        if (scheme != "http" && scheme != "https") return false
        return looksLikePairPath(head, decode = { it })
    }

    private fun looksLikePairPath(head: String, decode: (String) -> String): Boolean {
        val path = decode(head.substringAfter("://", head).substringAfter('/', "/"))
        return path.trimEnd('/').endsWith("/pair") || path.trimEnd('/') == "pair"
    }

    private fun decodeSafe(value: String, decode: (String) -> String): String =
        try {
            decode(value)
        } catch (_: Exception) {
            value
        }
}