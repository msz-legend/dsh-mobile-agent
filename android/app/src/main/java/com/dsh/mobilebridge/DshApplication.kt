// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.app.Application
import android.util.Log
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewStartUpConfig
import com.dsh.mobilebridge.a11y.A11yKeeper
import com.dsh.mobilebridge.a11y.A11yAlertPolicy
import com.dsh.mobilebridge.a11y.AndroidSecureSettingsAccess
import com.dsh.mobilebridge.a11y.CompositeSecureSettingsAccess
import com.dsh.mobilebridge.a11y.KeeperAction
import com.dsh.mobilebridge.a11y.SelfAdbShellChannel
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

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
        private const val TAG = "DshApplication"

        // A/B 开关：冷启动优化期用两次 Release 构建对比「预热 vs 不预热」，
        // 选出的值就是最终发布值；不是用户可配置项。
        private const val WEBVIEW_WARMUP_ENABLED = true

        /** 自动恢复巡检周期：2s 足够快，又不会给 SettingsProvider 造成写放大。 */
        private const val A11Y_CHECK_INTERVAL_SEC = 2L

        /** B-7：自动恢复死路告警的通知 id（dmb_alert 通道）与去重 key。 */
        private const val A11Y_ALERT_NOTIFICATION_ID = 2300
        private const val KEY_A11Y_ALERT_DAY = "a11y_alert_epoch_day"

        // 用进程级引用而不是 serviceRef：服务被杀掉时 serviceRef 已经置空，
        // 但 keeper 必须活着才能在下一个 tick 把服务写回启用列表。
        @Volatile private var a11yKeeperRef: A11yKeeper? = null
        private var a11yScheduler: ScheduledExecutorService? = null

        /** 供 AccessibilityServiceImpl 的连接/断开钩子调用；未初始化时返回 null。 */
        fun a11yKeeper(): A11yKeeper? = a11yKeeperRef
    }

    override fun onCreate() {
        super.onCreate()
        StartupInstrument.mark("app.onCreate.start")
        // 应用级 Context 持有：show_notification / get_state 的锁屏与屏幕状态查询只需要
        // applicationContext（NotificationManager / PowerManager / KeyguardManager 都可从它取），
        // 过去只在 AccessibilityServiceImpl.onServiceConnected 里赋值、onUnbind 置 null，
        // 导致无障碍服务被系统杀掉后这些能力连带报 permission_lost。
        PowerManagerHolder.context = applicationContext
        // 自启守护模式：PC 侧用 authToken="@local" 时由桥接层换成 App 自己保存的 token。
        // 这里只注入读取器，真正的 EncryptedSharedPreferences 初始化推迟到第一次用到。
        ShellDaemonBridge.localTokenProvider = { com.dsh.mobilebridge.wireless.DaemonTokenStore(this).readToken() }
        warmUpWebView()
        startA11yKeeper()
        StartupInstrument.mark("app.onCreate.end")
    }

    /**
     * 无障碍服务自动恢复巡检。组件名格式必须是 "包名/服务类全名"，与
     * Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES 的存储格式一致，否则补写无效。
     * 单线程 daemon：进程退出即止，不占后台 FGS 配额，也不拖慢冷启动。
     */
    private fun startA11yKeeper() {
        try {
            val keeper = A11yKeeper(
                "$packageName/${AccessibilityServiceImpl::class.java.name}",
                // 直写优先（App 被授予 WRITE_SECURE_SETTINGS 时零成本）；未授予时落到
                // 自连 ADB 的 shell 通道借权——shell uid 天然可写 Settings.Secure。
                CompositeSecureSettingsAccess(
                    AndroidSecureSettingsAccess(this),
                    SelfAdbShellChannel.create(this),
                ),
                { System.currentTimeMillis() },
                // REBIND 的「移除→写回」之间必须真睡 REBIND_GAP_MS，否则两步写会被系统合并、
                // 不触发重绑。重绑是罕见恢复路径，持锁 1s 不会卡住常规 tick（FixedDelay 会顺延）。
                { Thread.sleep(it) },
            )
            a11yKeeperRef = keeper
            val scheduler = Executors.newSingleThreadScheduledExecutor { runnable ->
                Thread(runnable, "dsh-a11y-keeper").apply { isDaemon = true }
            }
            a11yScheduler = scheduler
            scheduler.scheduleWithFixedDelay(
                {
                    // 定时线程里任何未捕获异常都会让后续调度静默停止，必须自己兜住。
                    try {
                        val result = keeper.check()
                        // B-7：两条死路（缺权限静默降级 / 连续失败到顶）不能只写 logcat，
                        // 发一条用户可见通知，一天内去重防 2s 巡检刷屏。
                        A11yAlertPolicy.reasonOf(result.action)?.let { reason ->
                            maybeAlertA11yRecovery(reason)
                        }
                        if (result.action !is KeeperAction.None && result.action !is KeeperAction.Skipped) {
                            Log.i(TAG, "a11y keeper: ${result.action} — ${result.detail}")
                        }
                    } catch (t: Throwable) {
                        Log.w(TAG, "a11y keeper check failed", t)
                    }
                },
                A11Y_CHECK_INTERVAL_SEC,
                A11Y_CHECK_INTERVAL_SEC,
                TimeUnit.SECONDS,
            )
        } catch (t: Throwable) {
            // 初始化失败不能拖垮 Application；Keeper 缺失时服务钩子走可选引用静默跳过。
            Log.w(TAG, "a11y keeper init failed", t)
        }
    }

    /**
     * B-7：自动恢复死路告警。走现有 dmb_alert 高优先级通知通道；同一自然日只发一次。
     * 通知权限被拒时系统会静默丢弃（与 show_notification 行为一致），不额外打扰。
     */
    private fun maybeAlertA11yRecovery(reason: A11yAlertPolicy.Reason) {
        try {
            val prefs = SecurePrefsProvider.appPrefs(this)
            val today = A11yAlertPolicy.epochDayOf(System.currentTimeMillis())
            if (prefs.getLong(KEY_A11Y_ALERT_DAY, -1L) == today) return
            prefs.edit().putLong(KEY_A11Y_ALERT_DAY, today).apply()
            val bodyRes = when (reason) {
                A11yAlertPolicy.Reason.NeedPermission -> R.string.a11y_alert_need_permission_body
                A11yAlertPolicy.Reason.MaxAttempts -> R.string.a11y_alert_max_attempts_body
            }
            NotificationHelper.show(
                this,
                NotificationHelper.AlertSpec(
                    title = getString(R.string.a11y_alert_title),
                    message = getString(bodyRes),
                    id = A11Y_ALERT_NOTIFICATION_ID,
                    ongoing = false,
                ),
            )
            Log.w(TAG, "a11y keeper dead-end alerted: $reason")
        } catch (t: Throwable) {
            Log.w(TAG, "a11y recovery alert failed", t)
        }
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
