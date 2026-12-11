// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import com.dsh.mobilebridge.R
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 连接失败兜底页的纯逻辑（原型 DMB-026）。
 *
 * 只做「错误 → 场景 → 文案」的映射，不碰 View：这样四场景的判定和文案选择可以在
 * JVM 单测里验证，UI 层只负责把结果贴到控件上。
 *
 * 场景与原型 `scenarios` 表一一对应：
 * - [Scenario.CACHED]    有离线会话缓存 + 超时：标题「暂时连不上电脑」，缓存区可见
 * - [Scenario.BLANK]     无缓存 + 超时：标题「暂时打不开控制页面」，不展示空白页
 * - [Scenario.TUNNEL]    电脑端隧道异常（Cloudflare 1033 之类）：明确「不是手机问题」
 * - [Scenario.RECOVERED] 软恢复成功：标题「已重新连接并重载页面」
 */
object FallbackState {

    enum class Scenario { CACHED, BLANK, TUNNEL, RECOVERED }

    /** 判定隧道类错误：这类失败换手机/换网络都没用，必须说清是电脑端。 */
    private val TUNNEL_MARKERS = listOf(
        "1033",
        "tunnel",
        "cloudflare",
        "arp.1033",
        "error 1033",
    )

    fun isTunnel(detail: String?): Boolean {
        val text = detail?.lowercase(Locale.ROOT) ?: return false
        return TUNNEL_MARKERS.any { text.contains(it) }
    }

    /**
     * 失败场景判定。
     *
     * 隧道优先于缓存：隧道不通时缓存会话点了也连不上，先让用户理解「不是手机问题」。
     * 有缓存走 CACHED（保留会话入口），没缓存走 BLANK（不展示空白页）。
     */
    fun classify(detail: String?, hasCache: Boolean): Scenario = when {
        isTunnel(detail) -> Scenario.TUNNEL
        hasCache -> Scenario.CACHED
        else -> Scenario.BLANK
    }

    fun kicker(scenario: Scenario): Int = when (scenario) {
        Scenario.CACHED -> R.string.fallback_kicker_cached
        Scenario.BLANK -> R.string.fallback_kicker_blank
        Scenario.TUNNEL -> R.string.fallback_kicker_tunnel
        Scenario.RECOVERED -> R.string.fallback_kicker_recovered
    }

    fun title(scenario: Scenario): Int = when (scenario) {
        Scenario.CACHED -> R.string.fallback_title_cached
        Scenario.BLANK -> R.string.fallback_title_blank
        Scenario.TUNNEL -> R.string.fallback_title_tunnel
        Scenario.RECOVERED -> R.string.fallback_title_recovered
    }

    fun reason(scenario: Scenario): Int = when (scenario) {
        Scenario.CACHED -> R.string.fallback_reason_cached
        Scenario.BLANK -> R.string.fallback_reason_blank
        Scenario.TUNNEL -> R.string.fallback_reason_tunnel
        Scenario.RECOVERED -> R.string.fallback_reason_recovered
    }

    fun errorType(scenario: Scenario): Int = when (scenario) {
        Scenario.TUNNEL -> R.string.fallback_type_tunnel
        Scenario.RECOVERED -> R.string.fallback_type_none
        else -> R.string.fallback_type_timeout
    }

    fun note(scenario: Scenario): Int = when (scenario) {
        Scenario.CACHED -> R.string.fallback_note_cached
        Scenario.BLANK -> R.string.fallback_note_blank
        Scenario.TUNNEL -> R.string.fallback_note_tunnel
        Scenario.RECOVERED -> R.string.fallback_note_recovered
    }

    /** 恢复成功态要显示绿色插画；失败态用灰色（原型 `.fallback-card[data-kind]`）。 */
    fun isRecovered(scenario: Scenario): Boolean = scenario == Scenario.RECOVERED

    /**
     * 「最近成功」：本次启动内没成功过返回空串，由调用方换成「本次尚未成功」；
     * 成功过就显示当天时刻（HH:mm），和原型事实行一致。
     */
    fun lastOkLabel(lastOkAtMs: Long): String {
        if (lastOkAtMs <= 0L) return ""
        return try {
            SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(lastOkAtMs))
        } catch (_: Exception) {
            ""
        }
    }

    /** 诊断区「发生时间」：完整到分钟，便于用户/客服对时间。 */
    fun stampLabel(epochMs: Long): String {
        if (epochMs <= 0L) return "—"
        return try {
            SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.getDefault()).format(Date(epochMs))
        } catch (_: Exception) {
            "—"
        }
    }

    /**
     * 诊断文本：错误码/通道/时间/说明四行，供「复制诊断信息」。
     * 复制出去的内容必须是可读的键值对，不是 WebView 的原始英文页。
     */
    fun diagnosticText(
        code: String,
        channel: String,
        stamp: String,
        note: String,
        appVersion: String,
    ): String = buildString {
        appendLine("DSH Mobile Agent $appVersion")
        appendLine("错误码：${code.ifBlank { "—" }}")
        appendLine("通道：${channel.ifBlank { "—" }}")
        appendLine("发生时间：$stamp")
        appendLine("说明：$note")
        val journal = EventJournal.dump()
        if (journal.isNotBlank()) {
            appendLine()
            appendLine("—— 最近连接事件 ——")
            append(journal)
        }
    }

    /** 错误码兜底：WebView 的 description 可能为空，不能因此显示「错误码：null」。 */
    fun errorCodeOf(detail: String?, fallback: String): String {
        val text = detail?.trim().orEmpty()
        return text.ifEmpty { fallback }
    }
}
