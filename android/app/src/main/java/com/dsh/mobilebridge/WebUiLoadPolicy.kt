// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

/**
 * WebView 加载决策（纯逻辑，无 Android 依赖，可单测）。
 *
 * 复盘：配对成功后 `loadWebUi()` 立刻把整页 Web UI（含审批卡、SSE）拉起来，
 * 实测冷启动 ~18s；而且这条路径**每轮 WS 重连的 CONNECTING 回调都会再走一次**
 * （`loadWebUi()` → `webView.loadUrl()`），重连越多白屏越久。
 *
 * 收敛目标：
 *  1. 同一 base 只 load 一次；WS 重连、热启回前台一律信任现存页面，不再重复 loadUrl
 *     （WS 断连由原生通道 + 页面内 SSE 自愈，与 WebView 生命周期解耦）。
 *  2. 主动重载（手动切换通道、重试、换绑、软恢复）必须立刻 load，不能被节流掉。
 *  3. 页面死活不再用「距上次 load 超时就整页重载」的时间窗猜测，改由 MainActivity
 *     的渲染进程兜底（onRenderProcessGone / 失败页 / url 启发式）以 force 升级重载。
 */
internal object WebUiLoadPolicy {
    /** 同一 base 在这段时间内视为刚加载过（force 重载时避免二次遮罩闪烁）。 */
    const val RECENT_LOAD_MS: Long = 120_000L

    data class Decision(
        /** true = 立刻 loadUrl；false = 完全不加载（信任现存页面）。 */
        val loadNow: Boolean,
        val reloadDelayMs: Long,
        /** true = 把加载遮罩重新盖上来；false = 依赖上次 load 的 onPageStarted/onPageCommitVisible。 */
        val showOverlay: Boolean,
    )

    /**
     * @param lastLoadedBase 上次成功发起 loadUrl 的 base（null 表示本进程还没 load 过）
     * @param lastLoadAt 上次 loadUrl 的系统时间（elapsedRealtime，毫秒）
     * @param now 当前系统时间（elapsedRealtime，毫秒）
     * @param force 用户显式动作（切换通道/重试/换绑）或页面死态兜底（调用方把死页升级为 force）
     */
    fun decide(
        base: String?,
        lastLoadedBase: String?,
        lastLoadAt: Long,
        now: Long,
        force: Boolean,
    ): Decision {
        val target = base?.trim()?.trimEnd('/')
        if (target.isNullOrEmpty()) return Decision(loadNow = false, reloadDelayMs = 0L, showOverlay = false)

        val previous = lastLoadedBase?.trim()?.trimEnd('/')
        val sameBase = previous == target
        val recentlyLoaded = sameBase && lastLoadAt > 0L && (now - lastLoadAt) in 0L..RECENT_LOAD_MS

        if (force) {
            // 用户动作/死页兜底 → 立刻重载；刚加载过的同 base 不重复盖遮罩（避免二次白屏闪烁）。
            return Decision(loadNow = true, reloadDelayMs = 0L, showOverlay = !recentlyLoaded)
        }
        if (sameBase) {
            // 热启信任现存页面：无论距上次 load 多久都不重载。页面被系统回收/渲染进程死掉
            // 的情形由 MainActivity 检测后以 force 升级兜底重载，不在这里做时间窗猜测。
            return Decision(loadNow = false, reloadDelayMs = 0L, showOverlay = false)
        }
        // 换了 base（首次/切换通道）：立刻 load，并显示加载态。
        return Decision(loadNow = true, reloadDelayMs = 0L, showOverlay = true)
    }
}
