// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

/**
 * WebView 冷启动收敛（纯逻辑，无 Android 依赖，可单测）。
 *
 * 复盘：配对成功后 `loadWebUi()` 立刻把整页 Web UI（含审批卡、SSE）拉起来，
 * 实测冷启动 ~18s；而且这条路径**每轮 WS 重连的 CONNECTING 回调都会再走一次**
 * （`loadWebUi()` → `webView.loadUrl()`），重连越多白屏越久。
 *
 * 收敛目标：
 *  1. 同一 base 只 load 一次；重连/回前台不再重复 loadUrl。
 *  2. 主动重载（手动切换通道、重试、换绑）必须立刻 load，不能被节流掉。
 *  3. 仍需要一次重载时稍作延迟，避免连续重连把多个 loadUrl 叠在一起。
 */
internal object WebUiLoadPolicy {
    /** 同一 base 在这段时间内重复请求视为冗余（WS 重连抖动）。 */
    const val RECENT_LOAD_MS: Long = 120_000L

    /** 需要重载但没有用户显式动作时的延迟，用来合并连续重连。 */
    const val COALESCE_DELAY_MS: Long = 400L

    data class Decision(
        /** true = 立刻 loadUrl；false 且 reloadDelayMs>0 = 延迟合并；都不满足 = 完全不加载。 */
        val loadNow: Boolean,
        val reloadDelayMs: Long,
        /** true = 把加载遮罩重新盖上来；false = 依赖上次 load 的 onPageStarted/onPageCommitVisible。 */
        val showOverlay: Boolean,
    )

    /**
     * @param lastLoadedBase 上次成功发起 loadUrl 的 base（null 表示本进程还没 load 过）
     * @param lastLoadAt 上次 loadUrl 的系统时间（elapsedRealtime，毫秒）
     * @param now 当前系统时间（elapsedRealtime，毫秒）
     * @param force 用户显式动作（切换通道/重试/换绑）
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
            // 用户动作 → 立刻重载；同一 base 的常规重载没必要再盖一次遮罩（避免重新白屏闪烁）。
            return Decision(loadNow = true, reloadDelayMs = 0L, showOverlay = !recentlyLoaded)
        }
        if (recentlyLoaded) {
            return Decision(loadNow = false, reloadDelayMs = 0L, showOverlay = false)
        }
        if (sameBase) {
            // 上次 load 已经是很久以前（进程仍存活，WebView 里页面可能被回收），合并成一次延迟重载。
            return Decision(loadNow = false, reloadDelayMs = COALESCE_DELAY_MS, showOverlay = true)
        }
        // 换了 base（首次/切换通道）：立刻 load，并显示加载态。
        return Decision(loadNow = true, reloadDelayMs = 0L, showOverlay = true)
    }
}