// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Application
import android.util.Log
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewStartUpConfig
import java.util.concurrent.Executors

/**
 * 进程级 WebView 预热：把「加载 WebView provider / 拉起渲染进程」从 Activity 首帧之后
 * 提前到进程创建时、在后台线程完成，冷启动时 WebView 首个可见帧能明显提前。
 *
 * 只预热，不 new WebView、不加载任何 URL，不改变任何安全边界；
 * WebView 版本不支持该能力时（老 provider / 厂商阉割）静默跳过，走原来的冷启动路径。
 *
 * 依赖 androidx.webkit 1.13.0 的 `WebViewCompat.startUpWebView`（该版本回调只有 onSuccess）。
 */
class DshApplication : Application() {

    companion object {
        // A/B 开关：冷启动优化期用两次 Release 构建对比「预热 vs 不预热」，
        // 选出的值就是最终发布值；不是用户可配置项。
        private const val WEBVIEW_WARMUP_ENABLED = true
    }

    override fun onCreate() {
        super.onCreate()
        StartupInstrument.mark("app.onCreate.start")
        // 自启守护模式：PC 侧用 authToken="@local" 时由桥接层换成 App 自己保存的 token。
        // 这里只注入读取器，真正的 EncryptedSharedPreferences 初始化推迟到第一次用到。
        ShellDaemonBridge.localTokenProvider = { com.dsh.mobilebridge.wireless.DaemonTokenStore(this).readToken() }
        warmUpWebView()
        StartupInstrument.mark("app.onCreate.end")
    }

    private fun warmUpWebView() {
        if (!WEBVIEW_WARMUP_ENABLED) {
            StartupInstrument.markOnce("webview.warmup.disabled")
            return
        }
        val executor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "dsh-webview-warmup").apply { isDaemon = true }
        }
        StartupInstrument.mark("webview.warmup.start")
        try {
            val config = WebViewStartUpConfig.Builder(executor)
                // UI 线程相关的启动任务留到真正 attach WebView 时做，避免拖慢首帧。
                .setShouldRunUiThreadStartUpTasks(false)
                .build()
            WebViewCompat.startUpWebView(
                config,
                object : WebViewCompat.WebViewStartUpCallback {
                    override fun onSuccess(result: androidx.webkit.WebViewStartUpResult) {
                        StartupInstrument.markOnce("webview.warmup.done")
                        val uiMs = result.totalTimeInUiThreadMillis
                        val maxTaskMs = result.maxTimePerTaskInUiThreadMillis
                        StartupInstrument.logMilestone(
                            "webview warmup done",
                            "uiThread=${uiMs ?: -1}ms maxTask=${maxTaskMs ?: -1}ms"
                        )
                    }
                }
            )
        } catch (e: Throwable) {
            // 不支持的 provider 会抛 UnsupportedOperationException；预热失败不影响主流程。
            StartupInstrument.mark("webview.warmup.unsupported")
            Log.w(StartupInstrument.TAG, "webview warmup unavailable: ${e.javaClass.simpleName}: ${e.message}")
        }
    }
}
