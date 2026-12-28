// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.animation.Animator
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.accessibility.AccessibilityManager
import android.view.animation.AccelerateDecelerateInterpolator
import android.view.animation.Animation
import android.view.animation.RotateAnimation
import android.view.inputmethod.InputMethodManager
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.dsh.mobilebridge.a11y.A11yAuthHealth
import com.dsh.mobilebridge.control.Channel
import com.dsh.mobilebridge.control.ChannelLabel
import com.dsh.mobilebridge.control.ChannelStore
import com.dsh.mobilebridge.control.EventJournal
import com.dsh.mobilebridge.control.FallbackState
import com.dsh.mobilebridge.control.RecoveryStepTracker
import com.dsh.mobilebridge.control.RouteSelector
import com.dsh.mobilebridge.control.WebSocketManager
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.progressindicator.LinearProgressIndicator
import com.google.zxing.integration.android.IntentIntegrator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request

class MainActivity : AppCompatActivity() {
    private lateinit var webView: WebView
    private lateinit var consentOverlay: View
    private lateinit var statusIndicator: View
    private lateinit var statusText: TextView
    private lateinit var channelChip: TextView
    private lateinit var topBarRefresh: ImageButton
    private lateinit var topBarPersonalAgent: ImageButton
    private lateinit var accessibilityBanner: View
    private lateinit var accessibilityBannerSummary: TextView
    private lateinit var accessibilityBannerDetails: LinearLayout
    private lateinit var accessibilityBannerChevron: TextView
    private val setupRows = mutableListOf<SetupRowBinding>()
    private lateinit var emptyState: View
    private lateinit var webLoadOverlay: View
    private lateinit var webLoadLoading: View
    private lateinit var webLoadMessage: TextView
    private lateinit var webLoadProgress: LinearProgressIndicator
    private lateinit var webLoadSubMessage: TextView
    private lateinit var webLoadLogo: View
    private lateinit var webLoadHalo: View

    // DMB-026：连接失败兜底页（原型「连接失败兜底页交互原型」）。
    // 加载态只留 spinner，失败态换成可读的解释 + 明确动作，绝不把原始英文报错页给用户。
    private lateinit var fallbackPage: View
    private lateinit var fallbackCard: View
    private lateinit var fallbackIllustration: ImageView
    private lateinit var fallbackKicker: TextView
    private lateinit var fallbackTitle: TextView
    private lateinit var fallbackReason: TextView
    private lateinit var fallbackFactChannel: TextView
    private lateinit var fallbackFactType: TextView
    private lateinit var fallbackFactLastOk: TextView
    private lateinit var fallbackPrimary: MaterialButton
    private lateinit var fallbackSwitch: MaterialButton
    private lateinit var fallbackDetailsToggle: TextView
    private lateinit var fallbackDetailsPanel: View
    private lateinit var fallbackDiagCode: TextView
    private lateinit var fallbackDiagChannel: TextView
    private lateinit var fallbackDiagTime: TextView
    private lateinit var fallbackDiagNote: TextView
    private lateinit var fallbackCopyDiag: TextView
    private lateinit var fallbackFeedback: TextView
    private lateinit var fallbackCacheBlock: View
    private lateinit var fallbackCacheList: LinearLayout
    private var fallbackScenario: FallbackState.Scenario = FallbackState.Scenario.BLANK
    private var fallbackDetail: String? = null
    private var fallbackDetailsOpen = false
    private var fallbackRecovering = false
    private var fallbackFailAtMs = 0L
    private val fallbackRecoverRunnable = Runnable { finishFallbackRecovery() }

    // B-12：软恢复每一步的真实完成状态；null = 不在恢复流程中。
    private var fallbackStepTracker: RecoveryStepTracker? = null

    // B-8：配对进行中的轻量进度框（不可取消），防止配对期间页面无状态。
    private var pairingProgressDialog: android.app.Dialog? = null

    // 等待反馈：Logo 呼吸动画 + 重连退避进度；离开已连接态的时刻用于「已等待 X 秒」。
    private var pulseAnimators: List<ObjectAnimator> = emptyList()
    private var waitTicker: Job? = null
    private var lastDisconnectedAtElapsed = 0L

    // 兜底页缓存：骨架屏动画 + 延迟入场替换，切页/重绘时统一取消。
    private val cacheAnimators = mutableListOf<Animator>()
    private var cacheRowSwapRunnable: Runnable? = null

    /** 本次进程内最近一次「Web 页面真的出图」的时刻，用于兜底页事实行的「最近成功」。 */
    private var lastWebOkAtMs = 0L

    // 原生首屏：WebView 首帧前先展示会话列表（缓存优先，后台刷新），点击直接落到对应会话。
    private lateinit var nativeFirstFrame: View
    private lateinit var nativeSessionList: LinearLayout
    private lateinit var nativeSessionsHint: TextView
    private lateinit var nativeSessionsRetry: MaterialButton
    private var nativeSessionsShown = false
    private var sessionFetchInFlight = false
    private var webUiReady = false
    private var pendingSessionJump: String? = null

    // WebView 加载兜底：cookie 同步后只 load 一次；可视信号隐藏 loading，失败时显示重试而不是白屏。
    private var webLoadFailed = false
    private var lastWebErrorAt = 0L
    private var webLoadTimeoutRunnable: Runnable? = null

    // Web UI 加载收敛：同 base 只 load 一次（WS 重连/热启信任现存页面），策略见 WebUiLoadPolicy。
    private var webUiLastLoadedBase: String? = null
    private var webUiLastLoadAt = 0L
    private var webUiReloadRunnable: Runnable? = null
    private var webUiLoadGeneration = 0
    private var webUiLoadStartedGeneration = -1
    // 热启安全网：渲染进程死亡/失败页/疑似静默回收时才允许兜底重载（正常热启绝不碰 WebView）。
    private var renderProcessDead = false
    // 自动原地恢复只给一次机会；再次发生直接给兜底页（重试按钮走 force），避免死循环重载。
    private var renderProcessRecoveryAttempted = false
    private var pendingControllerBind = false
    private var pendingConnectionStart = false
    private var firstOnStartSeen = false

    // 文件上传：一次选择只对应一个 callback，新请求/取消都只回调一次。
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    // Web 端解绑后的本地防线：状态归 ConnectionController 进程级持有，Activity 只读。
    private val localUnbound: Boolean get() = ConnectionController.isLocalUnbound()

    // 顶栏文案依赖「连接状态 × 无障碍开关」两维；无障碍从系统设置回来时要能按当前连接态重算。
    private var lastConnectionStatus: WebSocketManager.ConnectionStatus =
        WebSocketManager.ConnectionStatus.DISCONNECTED

    // DMB-025：顶栏通道胶囊（独立信息）与软恢复按钮状态。
    private var topBarRefreshRunning = false
    private var topBarRefreshNote: String? = null
    private var topBarRefreshAnimation: Animation? = null
    private val topBarRefreshRunnable = Runnable { finishTopBarRefresh() }

    // 扫码解析出的连接参数（仅内存，不持久化密码/连接码）
    private var scannedBase: String? = null
    private var scannedCode: String? = null

    private lateinit var prefs: android.content.SharedPreferences
    private lateinit var authStore: DeviceAuthStore
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var pairingInFlight = false
    private var pendingAutoPair = false

    // B-8：配对失败内联错误卡（空态页内，含「重新扫码」按钮）。
    private lateinit var pairingErrorCard: View
    private lateinit var pairingErrorTitle: TextView
    private lateinit var pairingErrorMessage: TextView
    private lateinit var pairingRetryScan: MaterialButton

    private data class SetupRowBinding(
        val root: View,
        val dot: TextView,
        val status: TextView,
        val done: CheckBox,
        val action: MaterialButton,
    )

    companion object {
        private const val TAG = "MainActivity"

        /** 骨架屏停留时长：足够让用户感知「正在恢复」，又不拖慢可点击时间。 */
        private const val CACHE_SKELETON_MS = 320L

        private const val KEY_CONSENT_GIVEN = SecurePrefsProvider.KEY_CONSENT_GIVEN
        private const val KEY_A11Y_PROMPT_DISMISSED = "a11y_prompt_dismissed"
        private const val KEY_AUTOSTART_CONFIRMED = "autostart_confirmed"
        private const val KEY_BG_LOCK_CONFIRMED = "bg_lock_confirmed"
        private const val KEY_BG_BATTERY_PROMPT_SHOWN = "bg_battery_prompt_shown"
        private const val KEY_CAMERA_DENIED_ONCE = "camera_denied_once"
        private const val KEY_NOTIF_ASKED_ONCE = "notif_asked_once"
        private const val KEY_PAIRING_PROMPT_DISMISSED = "pairing_prompt_dismissed"
        private const val DEVICE_COOKIE = "dmb"
        private const val REQ_CAMERA = 2001
        private const val REQ_POST_NOTIFICATIONS = 2002
        private const val REQ_FILE_CHOOSER = 2003
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        StartupInstrument.mark("activity.onCreate.start")
        // Android 15（targetSdk 35）默认强制 edge-to-edge：内容会画到状态栏/导航栏下面。
        // 这里显式关闭 decorFitsSystemWindows，再把系统栏和刘海高度作为根布局 padding，
        // 让原生顶栏（已连接 / 设备画像）不会被状态栏时间和图标盖住。
        WindowCompat.setDecorFitsSystemWindows(window, false)
        setContentView(R.layout.activity_main)

        val root = findViewById<View>(R.id.root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars =
                insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
                )
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
            insets
        }
        WindowInsetsControllerCompat(window, root).apply {
            isAppearanceLightStatusBars = true
            isAppearanceLightNavigationBars = true
        }
        ViewCompat.requestApplyInsets(root)

        StartupInstrument.mark("activity.setContentView.done")
        initViews()
        initPreferences()
        // B-2：通知权限请求不再放在 onCreate——首启时它会压在知情同意页之上；
        // 改为同意页点「同意并继续」之后、或冷启已同意用户进入主流程后再请求。
        setupWebView()
        checkFirstLaunch()
        // 深链冷启动：dshmobile://pair/?base=...&code=...
        intent?.let { handleIncomingIntent(it) }
        StartupInstrument.mark("activity.onCreate.end")
        // 首帧埋点：用 post 放到下一帧绘制后，拿到「用户看到界面」的真实时间点。
        window.decorView.post {
            StartupInstrument.markOnce("activity.firstFrame")
            StartupInstrument.logSnapshot("startup timeline @firstFrame")
            runDeferredStartupAfterFirstFrame()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun initViews() {
        webView = findViewById(R.id.webView)
        consentOverlay = findViewById(R.id.consentOverlay)
        statusIndicator = findViewById(R.id.statusIndicator)
        statusText = findViewById(R.id.statusText)
        channelChip = findViewById(R.id.channelChip)
        topBarRefresh = findViewById(R.id.topBarRefresh)
        topBarRefresh.setOnClickListener { runTopBarRefresh() }
        topBarPersonalAgent = findViewById(R.id.topBarPersonalAgent)
        topBarPersonalAgent.setOnClickListener { openPersonalAgent() }
        accessibilityBanner = findViewById(R.id.accessibilityBanner)
        accessibilityBannerSummary = findViewById(R.id.accessibilityBannerSummary)
        accessibilityBannerDetails = findViewById(R.id.accessibilityBannerDetails)
        accessibilityBannerChevron = findViewById(R.id.accessibilityBannerChevron)
        emptyState = findViewById(R.id.emptyState)
        webLoadOverlay = findViewById(R.id.webLoadOverlay)
        webLoadLoading = findViewById(R.id.webLoadLoading)
        webLoadMessage = findViewById(R.id.webLoadMessage)
        webLoadProgress = findViewById(R.id.webLoadProgress)
        webLoadSubMessage = findViewById(R.id.webLoadSubMessage)
        webLoadLogo = findViewById(R.id.webLoadLogo)
        webLoadHalo = findViewById(R.id.webLoadHalo)
        // DMB-026：连接失败兜底页（加载态/失败态共用一个覆盖层，只切 visibility）。
        fallbackPage = findViewById(R.id.fallbackPage)
        fallbackCard = findViewById(R.id.fallbackCard)
        fallbackIllustration = findViewById(R.id.fallbackIllustration)
        fallbackKicker = findViewById(R.id.fallbackKicker)
        fallbackTitle = findViewById(R.id.fallbackTitle)
        fallbackReason = findViewById(R.id.fallbackReason)
        fallbackFactChannel = findViewById(R.id.fallbackFactChannel)
        fallbackFactType = findViewById(R.id.fallbackFactType)
        fallbackFactLastOk = findViewById(R.id.fallbackFactLastOk)
        fallbackPrimary = findViewById(R.id.fallbackPrimary)
        fallbackSwitch = findViewById(R.id.fallbackSwitch)
        fallbackDetailsToggle = findViewById(R.id.fallbackDetailsToggle)
        fallbackDetailsPanel = findViewById(R.id.fallbackDetailsPanel)
        fallbackDiagCode = findViewById(R.id.fallbackDiagCode)
        fallbackDiagChannel = findViewById(R.id.fallbackDiagChannel)
        fallbackDiagTime = findViewById(R.id.fallbackDiagTime)
        fallbackDiagNote = findViewById(R.id.fallbackDiagNote)
        fallbackCopyDiag = findViewById(R.id.fallbackCopyDiag)
        fallbackFeedback = findViewById(R.id.fallbackFeedback)
        fallbackCacheBlock = findViewById(R.id.fallbackCacheBlock)
        fallbackCacheList = findViewById(R.id.fallbackCacheList)
        fallbackPrimary.setOnClickListener { runFallbackRecovery() }
        fallbackSwitch.setOnClickListener { showFallbackChannelSheet() }
        fallbackDetailsToggle.setOnClickListener {
            fallbackDetailsOpen = !fallbackDetailsOpen
            fallbackDetailsPanel.visibility = if (fallbackDetailsOpen) View.VISIBLE else View.GONE
            fallbackDetailsToggle.rotation = if (fallbackDetailsOpen) 180f else 0f
        }
        fallbackCopyDiag.setOnClickListener { copyFallbackDiagnostics() }
        nativeFirstFrame = findViewById(R.id.nativeFirstFrame)
        nativeSessionList = findViewById(R.id.nativeSessionList)
        nativeSessionsHint = findViewById(R.id.nativeSessionsHint)
        nativeSessionsRetry = findViewById(R.id.nativeSessionsRetry)
        nativeSessionsRetry.setOnClickListener { refreshNativeSessions(force = true) }
        // 覆盖层只用于视觉遮挡加载态，绝不能吃掉 WebView 表单/按钮的点击事件。
        webLoadOverlay.isClickable = false
        webLoadOverlay.isFocusable = false

        val consentCheckbox = findViewById<CheckBox>(R.id.consentCheckbox)
        val consentContinueButton = findViewById<MaterialButton>(R.id.consentContinueButton)
        val accessibilityBannerHeader = findViewById<View>(R.id.accessibilityBannerHeader)
        val accessibilityBannerClose = findViewById<MaterialButton>(R.id.accessibilityBannerClose)

        // 顶栏「⋮」扩展菜单已移除（用户要求）：不再展示入口，也不注册点击。

        consentCheckbox.setOnCheckedChangeListener { _, isChecked ->
            consentContinueButton.isEnabled = isChecked
        }
        consentContinueButton.setOnClickListener {
            prefs.edit().putBoolean(KEY_CONSENT_GIVEN, true).apply()
            // 同意后直接进入主页面，不再强制展示无障碍/配对引导页
            enterMainFlow()
            maybeAutoPair()
            // B-2：知情同意页收起之后再请求通知权限，避免系统弹窗压在同意页之上。
            requestNotificationPermissionIfNeeded()
        }

        // 后台稳定性 Banner：点击标题展开/收起，四项各自独立跳转
        accessibilityBannerHeader.setOnClickListener { toggleBannerExpanded() }
        accessibilityBannerClose.setOnClickListener {
            prefs.edit().putBoolean(KEY_A11Y_PROMPT_DISMISSED, true).apply()
            accessibilityBanner.visibility = View.GONE
        }
        setupRows.clear()
        setupRows += addSetupRow(R.string.setup_item_accessibility, false)
        setupRows += addSetupRow(R.string.setup_item_battery, false)
        setupRows += addSetupRow(R.string.setup_item_autostart, true)
        setupRows += addSetupRow(R.string.setup_item_bg_lock, true)
        // B-14：通知权限（Android 13+ 未授权时露出）；B-3：API29 截图授权入口。
        // 两行默认 GONE，按 refreshBanners() 的判定按需显示。
        setupRows += addSetupRow(R.string.setup_item_notifications, false)
        setupRows += addSetupRow(R.string.setup_item_screenshot, true)
        setupRows[4].root.visibility = View.GONE
        setupRows[5].root.visibility = View.GONE

        // 空态页扫码按钮（唯一配对入口）：persistent，替代白屏
        findViewById<MaterialButton>(R.id.emptyScanButton).setOnClickListener { onScanClicked() }

        // B-8：配对失败内联错误卡（空态页内），「重新扫码」直达扫码入口。
        pairingErrorCard = findViewById(R.id.pairingErrorCard)
        pairingErrorTitle = findViewById(R.id.pairingErrorTitle)
        pairingErrorMessage = findViewById(R.id.pairingErrorMessage)
        pairingRetryScan = findViewById(R.id.pairingRetryScan)
        pairingRetryScan.setOnClickListener { onScanClicked() }

        // 兜底页的「重新连接」已经在上面绑定到 runFallbackRecovery()（软恢复四步）。
        StartupInstrument.logMilestone("initViews done")
    }

    /**
     * 原生首屏：WebView 还没出图时先展示会话列表（缓存 → 实时 RPC）。
     *
     * 只在已配对时启用；未配对仍走空态扫码页。整个过程不阻塞 WebView 加载：
     * 实时拉取失败就静默保留缓存内容，用户点不到列表时也总能点「重新加载」。
     */
    private fun refreshNativeSessions(force: Boolean = false, onSettled: ((Boolean) -> Unit)? = null) {
        if (!hasPairing()) {
            onSettled?.invoke(true)
            return
        }
        if (nativeSessionsShown && !force) {
            onSettled?.invoke(true)
            return
        }
        if (sessionFetchInFlight && !force) {
            onSettled?.invoke(true)
            return
        }
        nativeSessionsShown = true
        nativeSessionsRetry.visibility = View.GONE
        // 只有本地缓存确实有会话时才亮出首屏；无缓存时保持 GONE，
        // 未连接时不再短暂闪出空的缓存会话页，改由加载 Logo 正常兜底。
        val cachedNow = SessionCache.recent(SessionCache.load(prefs), System.currentTimeMillis())
        if (cachedNow.isNotEmpty()) {
            nativeFirstFrame.visibility = View.VISIBLE
            nativeSessionsHint.text = getString(R.string.native_sessions_loading)
            renderNativeSessions(cachedNow)
        }
        val base = authStoreSafeBase()
        val token = authStore.deviceToken
        if (base == null || token == null) {
            onSettled?.invoke(false)
            return
        }
        sessionFetchInFlight = true
        scope.launch(Dispatchers.IO) {
            val started = android.os.SystemClock.elapsedRealtime()
            try {
                val items = SessionListFetcher.fetch(base, token)
                SessionCache.save(prefs, items)
                val shown = SessionCache.recent(items, System.currentTimeMillis())
                withContext(Dispatchers.Main) {
                    if (shown.isEmpty()) {
                        // 拉取结果为空（缓存也没有了）：收起首屏，交回 WebView / 加载态。
                        hideNativeFirstFrame()
                    } else {
                        nativeFirstFrame.visibility = View.VISIBLE
                        renderNativeSessions(shown)
                        nativeSessionsHint.text =
                            getString(R.string.native_sessions_offline_count, shown.size)
                    }
                    StartupInstrument.mark("native.sessions.fetched")
                    StartupInstrument.logMilestone(
                        "native sessions fetched",
                        "count=${shown.size} cost=${android.os.SystemClock.elapsedRealtime() - started}ms",
                    )
                    // B-12：软恢复第 4 步以「会话拉取协程结束」为完成信号。
                    onSettled?.invoke(true)
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    StartupInstrument.mark("native.sessions.fetchFailed")
                    // 有缓存就继续展示缓存，只在完全没有内容时才提示空态 + 重试，
                    // 避免一次网络抖动把已经画出来的会话列表清掉。
                    val cached = SessionCache.recent(SessionCache.load(prefs), System.currentTimeMillis())
                    if (cached.isEmpty()) {
                        // 无缓存且拉取失败：不亮出空首屏（消除闪现），保持加载态 / 兜底页。
                        hideNativeFirstFrame()
                    } else {
                        nativeFirstFrame.visibility = View.VISIBLE
                        renderNativeSessions(cached)
                        nativeSessionsHint.text =
                            getString(R.string.native_sessions_offline_count, cached.size)
                        nativeSessionsRetry.visibility = View.GONE
                    }
                    StartupInstrument.logMilestone("native sessions fetch failed", e.message)
                    // B-12：拉取失败也算「这一步已结束」，tracker 记失败而不是永远转圈。
                    onSettled?.invoke(false)
                }
            } finally {
                sessionFetchInFlight = false
            }
        }
    }

    private fun renderNativeSessions(items: List<SessionCache.SessionSummary>) {
        nativeSessionList.removeAllViews()
        if (items.isEmpty()) {
            val empty =
                TextView(this).apply {
                    setText(R.string.native_sessions_empty)
                    setTextColor(ContextCompat.getColor(this@MainActivity, R.color.text_secondary))
                    setPadding(0, 24, 0, 24)
                }
            nativeSessionList.addView(empty)
            return
        }
        items.forEach { item ->
            val card = layoutInflater.inflate(R.layout.view_native_session, nativeSessionList, false)
            card.findViewById<TextView>(R.id.nativeSessionTitle).text = SessionCache.displayTitle(item)
            val meta = card.findViewById<TextView>(R.id.nativeSessionMeta)
            meta.text =
                if (item.running) {
                    getString(R.string.native_session_running)
                } else {
                    SessionCache.displayRelative(item.updatedAt, System.currentTimeMillis())
                }
            card.setOnClickListener { jumpToSession(item.sessionId) }
            nativeSessionList.addView(card)
        }
    }

    /**
     * 点击原生首屏卡片 → 打开对应会话。
     *
     * DSH Web 没有「会话 URL」，当前会话写在 `localStorage['dsh.sessions.current']`（形如
     * `{"sessionId":"session-xxx"}`，宿主 UiWorkspaceService 启动时读取它恢复主视图）。
     * 所以这里不能在页面加载前写 storage，而是：Web 就绪后写入并触发宿主 UI 的会话切换。
     */
    private fun jumpToSession(sessionId: String) {
        if (sessionId.isBlank()) return
        StartupInstrument.sessionJumpRequested(sessionId, "native-first-frame")
        StartupInstrument.logMilestone("session jump requested", sessionId)
        if (!webUiReady) {
            pendingSessionJump = sessionId
            nativeFirstFrame.visibility = View.VISIBLE
            Toast.makeText(this, R.string.native_session_jump_pending, Toast.LENGTH_SHORT).show()
            return
        }
        applySessionJump(sessionId)
    }

    private fun applySessionJump(sessionId: String) {
        // 宿主的选会话 store 只在页面启动时从 localStorage 读一次（之后只写不读），
        // 所以「写 key + 回首页重载」是唯一可靠路径；同时清掉 subagentAddress，
        // 否则宿主会优先恢复子代理视图而不是目标会话。
        val base =
            authStoreSafeBase() ?: run {
                Toast.makeText(this, R.string.native_session_jump_failed, Toast.LENGTH_SHORT).show()
                return
            }
        val payload = org.json.JSONObject.quote(sessionId)
        val home = org.json.JSONObject.quote(base.trimEnd('/') + "/")
        webView.evaluateJavascript(
            """
            (function(){
              try{
                var key='dsh.sessions.current';
                var current={};
                try{
                  var raw=localStorage.getItem(key);
                  if(raw){ current=JSON.parse(raw)||{}; }
                }catch(e){ current={}; }
                if(current.sessionId===$payload && current.subagentAddress===undefined){
                  location.replace($home);
                  return true;
                }
                delete current.subagentAddress;
                current.sessionId=$payload;
                localStorage.setItem(key,JSON.stringify(current));
                location.replace($home);
                return true;
              }catch(e){ return false; }
            })();
            """.trimIndent(),
        ) { result ->
            val ok = result == "true"
            StartupInstrument.sessionJumpResult(ok, "js-reload")
            StartupInstrument.logMilestone("session jump result", "ok=$ok target=$sessionId")
            if (!ok) {
                Toast.makeText(this, R.string.native_session_jump_failed, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun hideNativeFirstFrame() {
        nativeFirstFrame.visibility = View.GONE
        nativeSessionsShown = false
    }

    private fun initPreferences() {
        StartupInstrument.mark("initPreferences.start")
        prefs = SecurePrefsProvider.appPrefs(this)
        authStore = DeviceAuthStore(this)
        StartupInstrument.mark("initPreferences.done")
    }

    private fun authStoreSafeBase(): String? =
        try {
            authStore.publicBase
        } catch (_: Exception) {
            null
        }

    private fun setupWebView() {
        StartupInstrument.mark("setupWebView.start")
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            loadWithOverviewMode = true
            useWideViewPort = true
        }
        // OPPO 后台会优先回收 WebView 渲染进程：主进程活着而 renderer 被杀时，
        // onRenderProcessGone 兜底整页重载，即「热启后白屏刷新」。BOUND 让 renderer
        // 优先级不低于宿主进程；本机已豁免电池优化，代价可控（同进程内存，非额外耗电项）。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_BOUND, true)
        }
        // 兜底优化：读取页面正文前 600 字符的探针。命中 edge.js 的纯文本错误
        // （mobile-bridge: … / too many pairing attempts）就把兜底页顶上去，
        // 不再让原始错误文案裸露在 WebView 里。
        val bridgeErrorProbeJs =
            "(function(){try{var t=(document.body&&document.body.innerText)||'';return t.trim().slice(0,600)}" +
                "catch(e){return ''}})()"
        webView.webViewClient =
            object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    url: String?,
                ): Boolean {
                    url?.let {
                        if (it.startsWith("http://") || it.startsWith("https://")) return false
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(it)))
                        } catch (_: Exception) {
                        }
                        return true
                    }
                    return false
                }

                override fun onPageStarted(
                    view: WebView?,
                    url: String?,
                    favicon: android.graphics.Bitmap?,
                ) {
                    super.onPageStarted(view, url, favicon)
                    webLoadFailed = false
                    StartupInstrument.mark("webview.pageStarted")
                    // 新的一次导航：先认为 Web 未就绪，避免把跳转命令写进旧页面。
                    if (!isPairUrl(url)) webUiReady = false
                    if (isPairUrl(url)) {
                        hideWebLoading()
                    } else {
                        // 新导航开始即收起旧的首屏内容，避免旧会话列表盖在加载态上方。
                        hideNativeFirstFrame()
                        showWebLoading()
                    }
                }

                override fun onPageCommitVisible(
                    view: WebView?,
                    url: String?,
                ) {
                    super.onPageCommitVisible(view, url)
                    // 内容开始可见即可撤掉 loading；不再为 cookie 做第二次 reload（会造成二次白屏）。
                    // 绑定页尤其不能被遮罩盖住，否则用户点不到「绑定」按钮。
                    StartupInstrument.markOnce("webview.firstCommitVisible")
                    StartupInstrument.logMilestone("webview first commit visible")
                    webUiReady = true
                    // B-12：软恢复第 3 步（重载页面）以「真实出图」为完成信号。
                    if (fallbackRecovering) {
                        fallbackStepTracker?.markCompleted(2)
                        renderRecoverySteps()
                    }
                    // 记录本次启动最近一次成功出图，兜底页「最近成功」事实行用得到。
                    if (!isPairUrl(url) && !webLoadFailed) lastWebOkAtMs = System.currentTimeMillis()
                    // 原生首屏在 Web 出图后让位；若用户在此之前点了会话卡，这里补上跳转。
                    hideNativeFirstFrame()
                    pendingSessionJump?.let {
                        val target = it
                        pendingSessionJump = null
                        applySessionJump(target)
                    }
                    if (!webLoadFailed || isPairUrl(url)) hideWebLoading()
                }

                override fun onPageFinished(
                    view: WebView?,
                    url: String?,
                ) {
                    super.onPageFinished(view, url)
                    if (isPairUrl(url)) {
                        hideWebLoading()
                        return
                    }
                    // 兜底优化：主文档 401/429/502 时 edge 直接回 text/plain 错误原文，
                    // 这种页面同样会走 onReceivedHttpError→onPageFinished，而旧的「报错
                    // 2 秒后允许收敛」时间窗会把兜底页撤掉，让原始文案裸露。改为内容
                    // 探针收敛：正文命中桥接错误文案就重新进入错误态（拿到真实文案后
                    // 可判成「桌面会话失效」场景）；正文健康才允许恢复/撤 loading。
                    val target = view ?: webView
                    target.evaluateJavascript(bridgeErrorProbeJs) { raw ->
                        val body = runCatching {
                            org.json.JSONTokener(raw ?: "null").nextValue() as? String
                        }.getOrNull().orEmpty()
                        if (FallbackState.isBridgeErrorText(body)) {
                            showWebError(body)
                            return@evaluateJavascript
                        }
                        if (webLoadFailed) {
                            // 超时/错误后页面又自己加载完成时，允许恢复；但刚报错 2 秒内不覆盖错误提示。
                            val recentlyFailed = SystemClock.elapsedRealtime() - lastWebErrorAt < 2_000L
                            if (recentlyFailed) return@evaluateJavascript
                            webLoadFailed = false
                        }
                        hideWebLoading()
                    }
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?,
                ) {
                    super.onReceivedError(view, request, error)
                    // 子资源（图标/字体）失败不应把整页替换成错误页；只处理主文档。
                    if (request?.isForMainFrame != true) return
                    Log.w(TAG, "webui error ${error?.errorCode} ${error?.description} ${request?.url}")
                    showWebError(error?.description?.toString())
                }

                override fun onReceivedHttpError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    errorResponse: WebResourceResponse?,
                ) {
                    super.onReceivedHttpError(view, request, errorResponse)
                    if (request?.isForMainFrame != true) return
                    val status = errorResponse?.statusCode ?: 0
                    Log.w(TAG, "webui httpError $status ${request?.url}")
                    showWebError(getString(R.string.web_load_http_error, status))
                }

                /**
                 * 渲染进程被系统回收/崩溃（后台内存压力常见）：页面已经死掉，不处理就是热启白屏。
                 * 标记死态后 [loadWebUi] 会把非 force 请求升级为一次兜底重载；再次发生不再循环
                 * 重载，直接给兜底页（重试按钮走 force 路径）。
                 */
                override fun onRenderProcessGone(
                    view: WebView?,
                    detail: RenderProcessGoneDetail?,
                ): Boolean {
                    val didCrash = detail?.didCrash() ?: true
                    Log.w(TAG, "webui renderProcessGone didCrash=$didCrash")
                    StartupInstrument.mark("webview.renderProcessGone")
                    renderProcessDead = true
                    webUiReady = false
                    if (view == null || renderProcessRecoveryAttempted) {
                        showWebError(getString(R.string.web_render_gone))
                    } else {
                        renderProcessRecoveryAttempted = true
                        // 渲染进程刚死，稍等一拍再原地重载；loadWebUi 因 renderProcessDead 升级为 force。
                        view.post { loadWebUi(force = false) }
                    }
                    return true // 已处理：避免系统按默认行为终止应用
                }
            }
        webView.webChromeClient =
            object : WebChromeClient() {
                /** <input type=file>：保存 callback，取消/新请求只回调一次，绝不启用 file://。 */
                override fun onShowFileChooser(
                    view: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?,
                ): Boolean {
                    this@MainActivity.filePathCallback?.onReceiveValue(null)
                    this@MainActivity.filePathCallback = filePathCallback
                    val params = fileChooserParams
                    val intent =
                        try {
                            val acceptsMedia =
                                params?.acceptTypes?.any {
                                    it.startsWith("image/") || it.startsWith("video/")
                                } == true
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && acceptsMedia) {
                                // Android 13+ 部分 ROM 的 GET_CONTENT 拉不起图库，OPEN_DOCUMENT 兼容路径更稳。
                                Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                                    addCategory(Intent.CATEGORY_OPENABLE)
                                    val types = params?.acceptTypes?.filter { it.contains("/") }.orEmpty()
                                    type = types.firstOrNull() ?: "*/*"
                                    if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                                    if (params?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                                }
                            } else {
                                params?.createIntent()
                                    ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                                        type = "*/*"
                                        addCategory(Intent.CATEGORY_OPENABLE)
                                    }
                            }.apply { addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION) }
                        } catch (_: Exception) {
                            Intent(Intent.ACTION_GET_CONTENT).apply {
                                type = "*/*"
                                addCategory(Intent.CATEGORY_OPENABLE)
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                        }
                    try {
                        startActivityForResult(intent, REQ_FILE_CHOOSER)
                    } catch (_: ActivityNotFoundException) {
                        this@MainActivity.filePathCallback?.onReceiveValue(null)
                        this@MainActivity.filePathCallback = null
                        Toast.makeText(this@MainActivity, "未找到可用的文件选择器", Toast.LENGTH_SHORT).show()
                    }
                    return true
                }

                // 仅把外部插件页的 window.alert（如「点个 Star / 知道了」）改为 Toast，避免整屏 AlertDialog 挡 WebView。
                override fun onJsAlert(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    result: JsResult?,
                ): Boolean {
                    runOnUiThread { Toast.makeText(this@MainActivity, message.orEmpty(), Toast.LENGTH_LONG).show() }
                    result?.confirm()
                    return true
                }

                /**
                 * B-1：WebChromeClient 未覆写 onJsConfirm 时默认行为是「静默返回 false」，
                 * 等于 APP 内所有 window.confirm 流程（解绑本机、清空配方等）一律被无声拒绝。
                 * 这里改成可见的 MaterialAlertDialog：确定 → JsResult.confirm()，
                 * 取消/关闭 → JsResult.cancel()，保留破坏性确认的业务语义。
                 */
                override fun onJsConfirm(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    result: JsResult?,
                ): Boolean {
                    val res = result ?: return false
                    runOnUiThread {
                        MaterialAlertDialogBuilder(this@MainActivity)
                            .setTitle(R.string.js_dialog_title)
                            .setMessage(message.orEmpty())
                            .setPositiveButton(R.string.js_dialog_confirm) { _, _ -> res.confirm() }
                            .setNegativeButton(R.string.js_dialog_cancel) { _, _ -> res.cancel() }
                            .setOnCancelListener { res.cancel() }
                            .show()
                    }
                    return true
                }

                /** B-1（补齐）：window.prompt 默认同样静默 cancel，一并给可见对话框。 */
                override fun onJsPrompt(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    defaultValue: String?,
                    result: JsPromptResult?,
                ): Boolean {
                    val res = result ?: return false
                    runOnUiThread {
                        val input =
                            android.widget.EditText(this@MainActivity).apply {
                                setText(defaultValue.orEmpty())
                            }
                        MaterialAlertDialogBuilder(this@MainActivity)
                            .setTitle(R.string.js_dialog_title)
                            .setMessage(message.orEmpty())
                            .setView(input)
                            .setPositiveButton(R.string.js_dialog_confirm) { _, _ -> res.confirm(input.text.toString()) }
                            .setNegativeButton(R.string.js_dialog_cancel) { _, _ -> res.cancel() }
                            .setOnCancelListener { res.cancel() }
                            .show()
                    }
                    return true
                }

                /**
                 * 把 Web 侧 console 转发到 logcat（tag `DshWeb`）。
                 *
                 * 真机排查白屏时这是唯一能看到页面内部报错的通道：release 包没有 devtools，
                 * adb logcat 里只看得到 WebView 进程，看不到 JS 异常。
                 */
                override fun onConsoleMessage(message: ConsoleMessage?): Boolean {
                    val m = message ?: return true
                    android.util.Log.i(
                        "DshWeb",
                        "[${m.messageLevel()}] ${m.message()} @${m.sourceId()}:${m.lineNumber()}",
                    )
                    return true
                }
            }
        // JS → 原生：解绑成功后立刻停 WS，避免用已撤销 token 反复 forceReconnect。
        // openExternal：用系统浏览器打开外链（欢迎卡 Star、兜底指引都走这条）。
        // WebView 没有覆写 onCreateWindow/setSupportMultipleWindows，window.open 在 APP 里
        // 等于没反应；这里用 Intent 拉起浏览器，返回 true 表示「已交给系统」。
        webView.addJavascriptInterface(
            object {
                @JavascriptInterface
                fun onUnbound() {
                    runOnUiThread { handleUnboundFromWeb() }
                }

                @JavascriptInterface
                fun openExternal(url: String?): Boolean = openExternalUrl(url)

                /** Personal Agent V1.0：跳转系统「通知使用权」授权页（只授权元数据访问）。 */
                @JavascriptInterface
                fun openNotificationAccess(): Boolean =
                    try {
                        startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
                        true
                    } catch (_: Exception) {
                        false
                    }

                /** Personal Agent V1.0：打开原生「个人智能体」页，与顶栏入口同一 Activity。 */
                @JavascriptInterface
                fun openPersonalAgent(): Boolean = this@MainActivity.openPersonalAgent()
            },
            "DmbNative",
        )
        StartupInstrument.mark("setupWebView.done")
    }

    /** 文件选择结果：任何分支都只把 callback 回调一次；取消/无结果传 null。 */
    private fun handleFileChooserResult(
        resultCode: Int,
        data: Intent?,
    ) {
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return
        if (resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return
        }
        val uris =
            try {
                FileChooserParams.parseResult(resultCode, data)
            } catch (_: Exception) {
                null
            }
        callback.onReceiveValue(uris?.takeIf { it.isNotEmpty() })
    }

    /** Web 端解绑成功：停 WS + 明确「未绑定/离线」态；只改内存 flag，不动 SharedPreferences/网络设置。 */
    private fun handleUnboundFromWeb() {
        if (localUnbound) return
        ConnectionController.setLocalUnbound(true)
        statusText.text = getString(R.string.status_unbound)
        (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
            ?.setColor(ContextCompat.getColor(this, R.color.error))
        renderChannelChip()
        Toast.makeText(this, "本机已解绑，控制连接已停止", Toast.LENGTH_SHORT).show()
    }

    /**
     * 用系统浏览器打开 http(s) 外链。只接受 http/https，别的一律拒掉，
     * 免得网页侧借这个桥拉起任意 scheme（intent:// 之类）。
     * 返回 true 表示「已交给系统」；false 时 JS 侧会显示可复制的地址兜底。
     */
    private fun openExternalUrl(url: String?): Boolean {
        val target = url?.trim().orEmpty()
        if (!target.startsWith("http://") && !target.startsWith("https://")) return false
        return try {
            val intent =
                Intent(Intent.ACTION_VIEW, Uri.parse(target))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) == null) {
                false
            } else {
                runOnUiThread {
                    try {
                        startActivity(intent)
                    } catch (_: Exception) {
                    }
                }
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    /** 服务端 401 后由 Controller 清凭证；这里只负责把 UI 回到未配对态。 */
    internal fun applyUnauthorizedUi() {
        statusText.text = getString(R.string.status_unbound)
        (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
            ?.setColor(ContextCompat.getColor(this, R.color.error))
        // 隐藏 WebView、显示持久空态页（含扫码入口），不再 loadWebUi。
        webView.visibility = View.GONE
        hideWebLoading()
        // 配对失效即“未连接”：同时收起缓存会话首屏，避免它盖在空态页上。
        hideNativeFirstFrame()
        emptyState.visibility = View.VISIBLE
        refreshBanners()
        Toast.makeText(this, "配对已失效，请重新扫码连接", Toast.LENGTH_LONG).show()
    }

    /** 加载态：遮住 WebView，避免冷启动/网络慢时看起来像白屏。 */
    private fun isPairUrl(url: String?): Boolean = url?.contains("/plugins/dsh-mobile-bridge/pair", ignoreCase = true) == true

    private fun showWebLoading() {
        cancelWebLoadTimers()
        if (isPairUrl(webView.url) || isPairUrl(webView.originalUrl)) {
            hideWebLoading()
            return
        }
        // 仅当首屏确有会话数据可看时才让位；空首屏不再拦截加载遮罩，
        // 未连接时用户看到的是加载 Logo 而不是短暂闪现的缓存会话页。
        if (nativeFirstFrame.visibility == View.VISIBLE && nativeSessionList.childCount > 0) {
            hideWebLoading()
            return
        }
        webLoadOverlay.isClickable = false
        webLoadOverlay.isFocusable = false
        webLoadOverlay.visibility = View.VISIBLE
        webLoadLoading.visibility = View.VISIBLE
        fallbackPage.visibility = View.GONE
        webLoadProgress.visibility = View.VISIBLE
        webLoadMessage.text = getString(R.string.web_loading)
        startLogoPulse()
        startWaitTicker()
        webLoadTimeoutRunnable =
            Runnable {
                if (!webLoadFailed && webView.originalUrl?.isNotEmpty() == true && webLoadOverlay.visibility == View.VISIBLE) {
                    showWebError(getString(R.string.web_load_timeout))
                }
            }
        webView.postDelayed(webLoadTimeoutRunnable, 60_000L)
    }

    /**
     * 错误态（DMB-026）：不再显示「页面加载失败：net::ERR_...」这种原始技术文案，
     * 而是按「隧道异常 / 有缓存超时 / 无缓存超时」切成四种人话场景。
     * 原始错误码只留在可展开的诊断区，并允许一键复制。
     */
    private fun showWebError(detail: String?) {
        if (isPairUrl(webView.url) || isPairUrl(webView.originalUrl)) return
        cancelWebLoadTimers()
        webLoadFailed = true
        lastWebErrorAt = android.os.SystemClock.elapsedRealtime()
        // B-12：恢复期间主文档加载失败——第 3 步记失败，而不是照常打勾。
        if (fallbackRecovering) {
            fallbackStepTracker?.markFailed(2)
            renderRecoverySteps()
        }
        fallbackDetail = detail
        fallbackFailAtMs = System.currentTimeMillis()
        val hasCache = SessionCache.recent(SessionCache.load(prefs), fallbackFailAtMs).isNotEmpty()
        fallbackScenario = FallbackState.classify(detail, hasCache)
        renderFallback()
        webLoadOverlay.visibility = View.VISIBLE
        webLoadLoading.visibility = View.GONE
        fallbackPage.visibility = View.VISIBLE
        webLoadProgress.visibility = View.GONE
    }

    /** 把当前场景贴到兜底页控件上；所有文案来自 strings/FallbackState，不硬编码。 */
    private fun renderFallback() {
        if (!::fallbackTitle.isInitialized) return
        val scenario = fallbackScenario
        fallbackKicker.setText(FallbackState.kicker(scenario))
        fallbackTitle.setText(FallbackState.title(scenario))
        fallbackReason.setText(FallbackState.reason(scenario))
        fallbackFactType.setText(FallbackState.errorType(scenario))
        val channels = ChannelStore.parse(authStore.channelsJson)
        val currentBase = ChannelStore.normalize(authStore.publicBase)
        val channelKind = channels.firstOrNull { ChannelStore.normalize(it.base) == currentBase }?.kind
        val channelText = if (channelKind != null) ChannelLabel.shortLabel(channelKind) else ""
        val transportText = RouteSelector.transportLabel(ConnectionController.currentTransport)
        fallbackFactChannel.text = if (channelText.isEmpty()) transportText else "$transportText · $channelText"
        val lastOk = FallbackState.lastOkLabel(lastWebOkAtMs)
        fallbackFactLastOk.text = lastOk.ifEmpty { getString(R.string.fallback_never_ok) }
        fallbackPrimary.setText(
            if (fallbackRecovering) R.string.fallback_primary_running else R.string.fallback_primary,
        )
        fallbackPrimary.isEnabled = !fallbackRecovering
        fallbackSwitch.isEnabled = !fallbackRecovering
        fallbackDetailsPanel.visibility = if (fallbackDetailsOpen) View.VISIBLE else View.GONE
        fallbackDetailsToggle.rotation = if (fallbackDetailsOpen) 180f else 0f

        val code =
            FallbackState.errorCodeOf(
                fallbackDetail,
                getString(R.string.web_load_failed_generic),
            )
        fallbackDiagCode.text = getString(R.string.fallback_diag_code) + "：" + code
        fallbackDiagChannel.text = getString(R.string.fallback_diag_channel) + "：" + fallbackFactChannel.text
        fallbackDiagTime.text = getString(R.string.fallback_diag_time) + "：" +
            FallbackState.stampLabel(fallbackFailAtMs)
        fallbackDiagNote.text = getString(R.string.fallback_diag_note) + "：" +
            getString(FallbackState.note(scenario))
        fallbackIllustration.setColorFilter(
            ContextCompat.getColor(
                this,
                if (FallbackState.isRecovered(scenario)) R.color.success else R.color.text_secondary,
            ),
        )
        renderFallbackCache(scenario != FallbackState.Scenario.BLANK)
    }

    /** 离线会话缓存：有缓存时展示最近 6 条，点卡片直接落到对应会话。 */
    private fun renderFallbackCache(show: Boolean) {
        clearCacheRows()
        fallbackCacheBlock.visibility = if (show) View.VISIBLE else View.GONE
        if (!show) return
        val now = System.currentTimeMillis()
        val items = SessionCache.recent(SessionCache.load(prefs), now)
        if (items.isEmpty()) {
            fallbackCacheBlock.visibility = View.GONE
            return
        }
        // 先给骨架屏呼吸占位，短暂延迟后换真实卡片逐张入场，
        // 避免「冷抽一屏静态列表」的观感，也给用户「正在恢复」的预期。
        renderCacheSkeleton(items.size.coerceAtMost(3))
        val swap =
            Runnable {
                if (fallbackPage.visibility == View.VISIBLE && fallbackCacheBlock.visibility == View.VISIBLE) {
                    renderCacheItems(items, now)
                }
            }
        cacheRowSwapRunnable = swap
        fallbackCacheList.postDelayed(swap, CACHE_SKELETON_MS)
    }

    private fun clearCacheRows() {
        cacheRowSwapRunnable?.let { fallbackCacheList.removeCallbacks(it) }
        cacheRowSwapRunnable = null
        cacheAnimators.forEach { it.cancel() }
        cacheAnimators.clear()
        fallbackCacheList.removeAllViews()
    }

    /** 骨架屏：每张卡两条呼吸占位条，宽度按标题/元信息比例。 */
    private fun renderCacheSkeleton(count: Int) {
        val density = resources.displayMetrics.density
        val pad = (14 * density).toInt()
        val contentWidth = (resources.displayMetrics.widthPixels * 0.62f).toInt()
        repeat(count) {
            val card =
                LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_native_session_card)
                    setPadding(pad, pad, pad, pad)
                }
            card.addView(
                View(this).apply {
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_skeleton_bar)
                    layoutParams = LinearLayout.LayoutParams(contentWidth, (13 * density).toInt())
                },
            )
            card.addView(
                View(this).apply {
                    background = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_skeleton_bar)
                    layoutParams =
                        LinearLayout.LayoutParams((contentWidth * 0.55f).toInt(), (10 * density).toInt()).apply {
                            topMargin = (9 * density).toInt()
                        }
                },
            )
            val pulse =
                ObjectAnimator.ofFloat(card, View.ALPHA, 0.45f, 1f).apply {
                    duration = 900L
                    repeatCount = ObjectAnimator.INFINITE
                    repeatMode = ObjectAnimator.REVERSE
                    interpolator = AccelerateDecelerateInterpolator()
                    start()
                }
            cacheAnimators += pulse
            fallbackCacheList.addView(card)
        }
    }

    /** 真实缓存卡：复用原生首屏的 view_native_session，逐张上滑淡入（stagger 70ms）。 */
    private fun renderCacheItems(
        items: List<SessionCache.SessionSummary>,
        now: Long,
    ) {
        cacheRowSwapRunnable = null
        cacheAnimators.forEach { it.cancel() }
        cacheAnimators.clear()
        fallbackCacheList.removeAllViews()
        val lift = 24f * resources.displayMetrics.density
        items.forEachIndexed { index, item ->
            val row = layoutInflater.inflate(R.layout.view_native_session, fallbackCacheList, false)
            row.findViewById<TextView>(R.id.nativeSessionTitle).text = SessionCache.displayTitle(item)
            row.findViewById<TextView>(R.id.nativeSessionMeta).text =
                SessionCache.displayRelative(item.updatedAt, now)
            row.setOnClickListener { jumpToSession(item.sessionId) }
            row.alpha = 0f
            row.translationY = lift
            fallbackCacheList.addView(row)
            row
                .animate()
                .alpha(1f)
                .translationY(0f)
                .setDuration(220L)
                .setStartDelay(index * 70L)
                .setInterpolator(AccelerateDecelerateInterpolator())
                .start()
        }
    }

    /** 四步软恢复：校验通道 → 重连 WS → 重载 WebView → 重拉会话；不杀进程、不重新配对。 */
    private fun runFallbackRecovery() {
        if (fallbackRecovering) return
        fallbackRecovering = true
        renderFallback()
        webView.removeCallbacks(fallbackRecoverRunnable)
        // B-12：每个勾绑定对应恢复动作的真实完成回调（通道刷新结束 / WS CONNECTED /
        // 页面真实出图 / 会话拉取结束）；超时未完成的步骤渲染为失败文案，
        // 不再按固定时间表假装成功。
        val tracker =
            RecoveryStepTracker(
                labels = listOf(
                    getString(R.string.fallback_step_channel),
                    getString(R.string.fallback_step_ws),
                    getString(R.string.fallback_step_web),
                    getString(R.string.fallback_step_sessions),
                ),
                stepTimeoutMs = 8_000L,
                nowMs = { android.os.SystemClock.elapsedRealtime() },
            )
        fallbackStepTracker = tracker
        fallbackFeedback.text = getString(R.string.fallback_running)
        renderRecoverySteps()
        // 第 1 步：通道刷新轮次结束即完成校验请求；真实可达性由第 2/3 步兜底判定。
        ConnectionController.onChannelsRefreshed = {
            tracker.markCompleted(0)
            renderRecoverySteps()
        }
        ConnectionController.refreshChannelsNow()
        // 第 2 步：applyConnectionStatus 收到 CONNECTED 时打勾（见该函数）。
        ConnectionController.forceReconnect("user-refresh")
        // 第 3 步：onPageCommitVisible 真实出图打勾；onReceivedError 记失败。
        loadWebUi(force = true)
        // 第 4 步：会话拉取协程结束时按成功/失败打勾。
        refreshNativeSessions(force = true, onSettled = { ok ->
            tracker.markCompleted(3, ok)
            renderRecoverySteps()
        })
        webView.postDelayed(fallbackRecoverRunnable, 2_400L)
    }

    /** B-12：把 tracker 当前真实状态画到兜底页反馈区；任意线程可调。 */
    private fun renderRecoverySteps() {
        val tracker = fallbackStepTracker ?: return
        runOnUiThread {
            fallbackFeedback.text = tracker.render(getString(R.string.fallback_step_failed_note)).joinToString("\n")
        }
    }

    private fun finishFallbackRecovery() {
        webView.removeCallbacks(fallbackRecoverRunnable)
        fallbackRecovering = false
        fallbackDetail = null
        val tracker = fallbackStepTracker
        ConnectionController.onChannelsRefreshed = null
        // 页面加载在 runFallbackRecovery() 里已经 force 过；这里不再二次 loadUrl，
        // 只等 commit 结果：成功就撤掉遮罩，失败则 onReceivedError 重新弹兜底页。
        val succeeded = webUiReady && !webLoadFailed
        webLoadFailed = false
        if (succeeded) {
            fallbackStepTracker = null
            fallbackFeedback.text = getString(R.string.fallback_title_recovered)
            webView.postDelayed({
                if (!webLoadFailed && webLoadOverlay.visibility == View.VISIBLE) hideWebLoading()
            }, 1_200L)
        } else {
            // B-12：失败收尾——已完成步骤保留，仍在跑的步骤到各自超时点后由这发
            // 延迟渲染补上失败文案，而不是全部照常打勾。
            fallbackFeedback.text =
                tracker?.render(getString(R.string.fallback_step_failed_note))?.joinToString("\n").orEmpty()
            tracker?.let { t ->
                webView.postDelayed({
                    if (!fallbackRecovering && fallbackStepTracker === t) {
                        fallbackFeedback.text =
                            t.render(getString(R.string.fallback_step_failed_note)).joinToString("\n")
                    }
                }, 33_000L)
            }
            // B-13：兜底恢复失败时消费挂起的会话跳转并明确提示，不再静默丢失。
            pendingSessionJump?.let {
                pendingSessionJump = null
                Toast.makeText(this, R.string.native_session_jump_lost, Toast.LENGTH_LONG).show()
            }
            webView.postDelayed({
                if (!webLoadFailed && webLoadOverlay.visibility == View.VISIBLE) hideWebLoading()
            }, 6_000L)
        }
    }

    /** 切换通道弹层（原型 sheet）：只列电脑端已下发并缓存的通道，白名单由 switchToChannel 再校验一次。 */
    private fun showFallbackChannelSheet() {
        val view = layoutInflater.inflate(R.layout.view_fallback_channel_sheet, null, false)
        val dialog =
            MaterialAlertDialogBuilder(this)
                .setView(view)
                .create()
        val list = view.findViewById<LinearLayout>(R.id.fallbackChannelList)
        val empty = view.findViewById<TextView>(R.id.fallbackChannelEmpty)
        val channels = ChannelStore.parse(authStore.channelsJson)
        val current = ChannelStore.normalize(authStore.publicBase)
        if (channels.isEmpty()) {
            empty.visibility = View.VISIBLE
        } else {
            channels.forEach { channel ->
                val isCurrent = ChannelStore.normalize(channel.base) == current
                val row =
                    TextView(this).apply {
                        background = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_native_session_card)
                        text = ChannelLabel.shortLabel(channel.kind) +
                            if (isCurrent) "（" + getString(R.string.fallback_channel_current) + "）" else ""
                        setTextColor(ContextCompat.getColor(this@MainActivity, R.color.text_primary))
                        textSize = 14f
                        val p = (12 * resources.displayMetrics.density).toInt()
                        setPadding(p, p, p, p)
                        setOnClickListener {
                            switchToChannel(channel.base, ChannelLabel.shortLabel(channel.kind))
                            dialog.dismiss()
                        }
                    }
                list.addView(row)
            }
        }
        view.findViewById<MaterialButton>(R.id.fallbackChannelClose).setOnClickListener { dialog.dismiss() }
        dialog.show()
    }

    /** 诊断信息一键复制：离线也能把上下文交给客服，内容是可读键值对而非原始英文页。 */
    private fun copyFallbackDiagnostics() {
        val code =
            FallbackState.errorCodeOf(
                fallbackDetail,
                getString(R.string.web_load_failed_generic),
            )
        val text =
            FallbackState.diagnosticText(
                code = code,
                channel = fallbackFactChannel.text.toString(),
                stamp = FallbackState.stampLabel(fallbackFailAtMs),
                note = getString(FallbackState.note(fallbackScenario)),
                appVersion =
                    try {
                        packageManager.getPackageInfo(packageName, 0).versionName ?: ""
                    } catch (_: Exception) {
                        ""
                    },
            )
        val cm = getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        cm.setPrimaryClip(android.content.ClipData.newPlainText("dsh-fallback-diagnostics", text))
        Toast.makeText(this, R.string.fallback_copied, Toast.LENGTH_SHORT).show()
    }

    private fun hideWebLoading() {
        cancelWebLoadTimers()
        stopLogoPulse()
        stopWaitTicker()
        webLoadOverlay.visibility = View.GONE
        fallbackPage.visibility = View.GONE
        webLoadLoading.visibility = View.VISIBLE
        webLoadProgress.visibility = View.VISIBLE
        webLoadFailed = false
    }

    private fun cancelWebLoadTimers() {
        webLoadTimeoutRunnable?.let { webView.removeCallbacks(it) }
        webLoadTimeoutRunnable = null
    }

    /** 离开已连接态的时刻；加载遮罩的「已等待 X 秒」与进度条都依赖它。 */
    private fun trackDisconnectForWaitFeedback(status: WebSocketManager.ConnectionStatus) {
        if (status == WebSocketManager.ConnectionStatus.CONNECTED) {
            lastDisconnectedAtElapsed = 0L
        } else if (lastDisconnectedAtElapsed == 0L) {
            lastDisconnectedAtElapsed = android.os.SystemClock.elapsedRealtime()
        }
    }

    private fun waitElapsedMs(): Long =
        if (lastDisconnectedAtElapsed == 0L) {
            0L
        } else {
            android.os.SystemClock.elapsedRealtime() - lastDisconnectedAtElapsed
        }

    /** 呼吸 Logo：缩放 + 光晕 alpha 交替，节奏 1.2s；等待态与失败态共用视觉语言。 */
    private fun startLogoPulse() {
        if (pulseAnimators.isNotEmpty()) return
        val scale =
            ObjectAnimator
                .ofPropertyValuesHolder(
                    webLoadLogo,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 0.94f, 1.06f),
                    PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.94f, 1.06f),
                ).apply {
                    duration = 1200L
                    repeatCount = ObjectAnimator.INFINITE
                    repeatMode = ObjectAnimator.REVERSE
                    interpolator = AccelerateDecelerateInterpolator()
                }
        val halo =
            ObjectAnimator.ofFloat(webLoadHalo, View.ALPHA, 0.35f, 0.9f).apply {
                duration = 1200L
                repeatCount = ObjectAnimator.INFINITE
                repeatMode = ObjectAnimator.REVERSE
                interpolator = AccelerateDecelerateInterpolator()
            }
        pulseAnimators = listOf(scale, halo)
        pulseAnimators.forEach { it.start() }
    }

    private fun stopLogoPulse() {
        pulseAnimators.forEach { it.cancel() }
        pulseAnimators = emptyList()
        webLoadLogo.scaleX = 1f
        webLoadLogo.scaleY = 1f
        webLoadHalo.alpha = 1f
    }

    /** 500ms 一跳的等待反馈循环：文案跟连接状态，进度条跟重连退避周期。 */
    private fun startWaitTicker() {
        stopWaitTicker()
        waitTicker =
            scope.launch {
                while (isActive) {
                    renderWaitFeedback()
                    delay(500L)
                }
            }
    }

    private fun stopWaitTicker() {
        waitTicker?.cancel()
        waitTicker = null
    }

    /**
     * 等待态实时反馈：
     * - 文案：已连接（在拉页面）→「正在加载控制台」；首连 →「正在连接」；其余 →「正在重新连接」。
     * - 进度：重连时有固定退避窗口 → 确定进度条在当前窗口内循环填充；
     *   首连/已连/切通道换 manager 的空窗 → 不定态。
     */
    private fun renderWaitFeedback() {
        if (webLoadLoading.visibility != View.VISIBLE) return
        webLoadMessage.setText(
            when (lastConnectionStatus) {
                WebSocketManager.ConnectionStatus.CONNECTED -> R.string.web_loading
                WebSocketManager.ConnectionStatus.CONNECTING -> R.string.status_connecting
                else -> R.string.status_reconnecting
            },
        )
        val elapsedMs = waitElapsedMs()
        val snapshot =
            if (lastConnectionStatus == WebSocketManager.ConnectionStatus.CONNECTED) {
                null
            } else {
                ConnectionController.reconnectSnapshot()
            }
        if (snapshot == null) {
            setIndeterminateSafe(true)
            val elapsedSec = (elapsedMs / 1000L).toInt()
            if (elapsedSec >= 3) {
                webLoadSubMessage.visibility = View.VISIBLE
                webLoadSubMessage.text = getString(R.string.web_wait_elapsed, elapsedSec)
            } else {
                webLoadSubMessage.visibility = View.GONE
            }
            return
        }
        val (attempt, nextDelayMs) = snapshot
        setIndeterminateSafe(false)
        webLoadSubMessage.visibility = View.VISIBLE
        webLoadSubMessage.text =
            getString(R.string.web_reconnect_sub, attempt + 1, (elapsedMs / 1000L).toInt())
        val window = (nextDelayMs ?: 30_000L).coerceAtLeast(1_000L)
        val fraction = ((elapsedMs % window).toFloat() / window).coerceIn(0f, 1f)
        webLoadProgress.setProgressCompat((fraction * 100f).toInt(), true)
    }

    /** Material 进度条可见时不允许切 indeterminate，先隐身再切是官方推荐解法。 */
    private fun setIndeterminateSafe(desired: Boolean) {
        if (webLoadProgress.isIndeterminate == desired) return
        webLoadProgress.visibility = View.INVISIBLE
        webLoadProgress.isIndeterminate = desired
        webLoadProgress.visibility = View.VISIBLE
    }

    private fun checkFirstLaunch() {
        StartupInstrument.mark("checkFirstLaunch.start")
        if (!prefs.getBoolean(KEY_CONSENT_GIVEN, false)) {
            // 使用须知仅在首次安装展示一次（Play 无障碍政策要求）
            showConsentPage()
        } else {
            // 直接进入主页面，不再每次展示无障碍/配对引导页
            enterMainFlow()
            // B-2：冷启已同意用户维持「启动即请求一次」的行为，但避开同意页。
            requestNotificationPermissionIfNeeded()
        }
        StartupInstrument.mark("checkFirstLaunch.end")
    }

    /**
     * 进入主页面：Web 视图始终可见；无障碍未开启时显示顶部 Banner（不打断）；
     * 未配对时弹窗提醒并提供扫码入口；已配对则建立连接。
     */
    private fun enterMainFlow() {
        StartupInstrument.mark("enterMainFlow.start")
        StartupInstrument.mark("enterMainFlow.hideOverlays.start")
        hideOverlays()
        StartupInstrument.mark("enterMainFlow.hideOverlays.end")
        StartupInstrument.mark("refreshBanners.start")
        refreshBanners()
        StartupInstrument.mark("refreshBanners.end")
        StartupInstrument.mark("hasPairing.start")
        val paired = hasPairing()
        StartupInstrument.mark("hasPairing.end")
        if (paired) {
            emptyState.visibility = View.GONE
            webView.visibility = View.VISIBLE
            StartupInstrument.mark("refreshNativeSessions.start")
            refreshNativeSessions()
            StartupInstrument.mark("refreshNativeSessions.end")
            // 连接链路（FGS/WS/NetworkMonitor）推迟到首帧之后，避免阻塞用户看到界面。
            pendingConnectionStart = true
        } else {
            // P0-1：未配对时展示持久空态页（含扫码/手动按钮），再弹一次引导弹窗
            webView.visibility = View.GONE
            hideWebLoading()
            emptyState.visibility = View.VISIBLE
            showPairingPrompt()
        }
        StartupInstrument.mark("enterMainFlow.end")
    }

    private fun addSetupRow(
        titleRes: Int,
        manual: Boolean,
    ): SetupRowBinding {
        val row = layoutInflater.inflate(R.layout.view_setup_item, accessibilityBannerDetails, false)
        row.findViewById<TextView>(R.id.setupItemTitle).setText(titleRes)
        val binding =
            SetupRowBinding(
                root = row,
                dot = row.findViewById(R.id.setupItemDot),
                status = row.findViewById(R.id.setupItemStatus),
                done = row.findViewById(R.id.setupItemDone),
                action = row.findViewById(R.id.setupItemAction),
            )
        binding.done.visibility = if (manual) View.VISIBLE else View.GONE
        accessibilityBannerDetails.addView(row)
        return binding
    }

    private fun toggleBannerExpanded() {
        val expanded = accessibilityBannerDetails.visibility == View.VISIBLE
        accessibilityBannerDetails.visibility = if (expanded) View.GONE else View.VISIBLE
        accessibilityBannerChevron.text = if (expanded) "▾" else "▴"
    }

    /** 后台稳定性 Banner：四项各自独立；完成前保持显示，关闭后本次不再提醒。 */
    private fun refreshBanners() {
        val a11yState = a11yHealthState()
        // 以「系统真的绑定了服务」为健康口径：在列但未运行不算可操作，需在健康卡里提示。
        val a11yOn = !A11yAuthHealth.needsUserAction(a11yState)
        val batteryOk = isIgnoringBatteryOptimizations()
        val autostartDone = prefs.getBoolean(KEY_AUTOSTART_CONFIRMED, false)
        val lockDone = prefs.getBoolean(KEY_BG_LOCK_CONFIRMED, false)
        val completed =
            (if (a11yOn) 1 else 0) + (if (batteryOk) 1 else 0) +
                (if (autostartDone) 1 else 0) + (if (lockDone) 1 else 0)
        // B-14：Android 13+ 通知权限未授权时清单加一项，拒绝后不再无补救。
        val notifApplicable =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) !=
                PackageManager.PERMISSION_GRANTED
        // B-3：API 29 截图走 MediaProjection，必须进 App 授权一次（ProfileActivity 是唯一入口）；
        // 30+ 用无障碍截图免授权，不显示该行。
        val shotApplicable =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.R && !ScreenCaptureManager.isAuthorized()
        val applicableCount = 4 + (if (notifApplicable) 1 else 0) + (if (shotApplicable) 1 else 0)
        val dismissed = prefs.getBoolean(KEY_A11Y_PROMPT_DISMISSED, false)

        if (completed >= applicableCount && dismissed) {
            prefs.edit().putBoolean(KEY_A11Y_PROMPT_DISMISSED, false).apply()
        }
        val show =
            prefs.getBoolean(KEY_CONSENT_GIVEN, false) && hasPairing() &&
                completed < applicableCount && !dismissed
        accessibilityBanner.visibility = if (show) View.VISIBLE else View.GONE
        accessibilityBannerSummary.text =
            when {
                // 无障碍是「能不能操作手机」的硬前提，标题栏先把它说成一句可点的话，
                // 而不是混在「已完成 1/4 项」里让用户自己去数。
                !a11yOn && a11yState == A11yAuthHealth.State.WIPED ->
                    getString(R.string.accessibility_banner_cta_a11y_wiped)
                !a11yOn && a11yState == A11yAuthHealth.State.NEVER_ENABLED ->
                    getString(R.string.accessibility_banner_cta_a11y)

                completed >= applicableCount -> getString(R.string.accessibility_banner_summary_done)

                else -> getString(R.string.accessibility_banner_summary_progress, completed, applicableCount)
            }
        // 顶栏随「配对 / 解绑 / 无障碍」三件事一起刷新：未配对说「扫码连接」，
        // 已配对才谈「可操作 / 无障碍未开启」。
        if (localUnbound || !hasPairing()) {
            statusText.text = getString(R.string.status_unbound)
            (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
                ?.setColor(ContextCompat.getColor(this, R.color.error))
        } else {
            renderTopBarStatus(lastConnectionStatus)
        }
        renderChannelChip()

        if (setupRows.size != 6) return
        // 健康卡自检：无障碍行按四态展示，重点区分「授权已失效」与「从未开启」。
        bindRow(
            setupRows[0],
            when (a11yState) {
                A11yAuthHealth.State.BOUND -> R.string.setup_status_on
                A11yAuthHealth.State.WIPED -> R.string.setup_status_a11y_wiped
                A11yAuthHealth.State.ENABLED_UNBOUND -> R.string.setup_status_a11y_unbound
                A11yAuthHealth.State.NEVER_ENABLED -> R.string.setup_status_off
            },
            when (a11yState) {
                A11yAuthHealth.State.BOUND -> R.color.success
                A11yAuthHealth.State.WIPED -> R.color.error
                else -> R.color.warning
            },
            R.string.setup_action_settings,
        ) {
            openAccessibilitySettings()
        }
        bindRow(
            setupRows[1],
            if (batteryOk) R.string.setup_status_unrestricted else R.string.setup_status_restricted,
            if (batteryOk) R.color.success else R.color.warning,
            R.string.setup_action_settings,
        ) {
            openBatterySettings()
        }
        bindRow(
            setupRows[2],
            if (autostartDone) R.string.setup_status_confirmed else R.string.setup_status_confirm,
            if (autostartDone) R.color.success else R.color.warning,
            R.string.setup_action_settings,
        ) {
            openAutoStartSettings()
        }
        bindRow(
            setupRows[3],
            if (lockDone) R.string.setup_status_confirmed else R.string.setup_status_confirm,
            if (lockDone) R.color.success else R.color.warning,
            R.string.setup_action_steps,
        ) {
            openBackgroundLockGuide()
        }

        // B-14：通知权限行只在 Android 13+ 且未授权的设备上露出。
        setupRows[4].root.visibility = if (notifApplicable) View.VISIBLE else View.GONE
        if (notifApplicable) {
            bindRow(
                setupRows[4],
                R.string.setup_status_not_granted,
                R.color.warning,
                R.string.setup_action_enable,
            ) {
                // 首次点「去开启」走系统弹窗；已二次拒绝（系统静默拉黑）则直达应用详情页。
                if (prefs.getBoolean(KEY_NOTIF_ASKED_ONCE, false)) {
                    openAppDetails()
                } else {
                    prefs.edit().putBoolean(KEY_NOTIF_ASKED_ONCE, true).apply()
                    requestNotificationPermissionIfNeeded()
                }
            }
        }

        // B-3：API29 截图授权行——此前 ProfileActivity 是无人启动的死入口，从这里可达。
        setupRows[5].root.visibility = if (shotApplicable) View.VISIBLE else View.GONE
        if (shotApplicable) {
            bindRow(
                setupRows[5],
                R.string.setup_status_shot_needed,
                R.color.warning,
                R.string.setup_action_authorize,
            ) {
                try {
                    startActivity(Intent(this, ProfileActivity::class.java))
                } catch (_: Exception) {
                    openAppDetails()
                }
            }
        }

        bindManualCheck(setupRows[2].done, KEY_AUTOSTART_CONFIRMED, autostartDone, R.string.setup_item_done)
        bindManualCheck(setupRows[3].done, KEY_BG_LOCK_CONFIRMED, lockDone, R.string.setup_item_done)
    }

    private fun bindRow(
        binding: SetupRowBinding,
        statusRes: Int,
        colorRes: Int,
        actionRes: Int,
        action: () -> Unit,
    ) {
        binding.dot.setTextColor(ContextCompat.getColor(this, colorRes))
        binding.status.text = getString(statusRes)
        binding.action.setText(actionRes)
        binding.action.setOnClickListener { action() }
    }

    private fun bindManualCheck(
        check: CheckBox,
        key: String,
        checked: Boolean,
        textRes: Int,
    ) {
        check.setText(textRes)
        check.setOnCheckedChangeListener(null)
        check.isChecked = checked
        check.setOnCheckedChangeListener { _, value ->
            prefs.edit().putBoolean(key, value).apply()
            refreshBanners()
        }
    }

    private fun isIgnoringBatteryOptimizations(): Boolean {
        val pm = getSystemService(POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    private fun openBatterySettings() {
        try {
            startActivity(
                Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:$packageName"),
                ),
            )
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            } catch (e2: Exception) {
                openAppDetails()
            }
        }
    }

    private fun openAutoStartSettings() {
        val candidates =
            listOf(
                ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
                ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"),
            )
        for (component in candidates) {
            val intent = Intent().setComponent(component)
            if (packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) != null) {
                try {
                    startActivity(intent)
                    return
                } catch (_: Exception) {
                    // try next OEM entry
                }
            }
        }
        Toast.makeText(this, R.string.autostart_unavailable, Toast.LENGTH_LONG).show()
        openAppDetails()
    }

    private fun openAppDetails() {
        try {
            startActivity(
                Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:$packageName"),
                ),
            )
        } catch (_: Exception) {
            startActivity(Intent(Settings.ACTION_SETTINGS))
        }
    }

    private fun openBackgroundLockGuide() {
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.bg_lock_dialog_title)
            .setMessage(R.string.bg_lock_dialog_message)
            .setPositiveButton(R.string.bg_lock_open_recents) { _, _ ->
                val service = AccessibilityServiceImpl.serviceRef.get()
                if (service == null) {
                    Toast.makeText(this, R.string.bg_lock_unavailable, Toast.LENGTH_LONG).show()
                    openAccessibilitySettings()
                } else {
                    service.performGlobalAction(AccessibilityService.GLOBAL_ACTION_RECENTS)
                    Toast.makeText(this, "已打开最近任务，请长按 DSH Mobile Agent 卡片并点「锁定」", Toast.LENGTH_LONG).show()
                }
            }.setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    /** 未配对弹窗：主页面之上提示，唯一入口是扫码一键配对；「不再提醒」落盘（B-11）。 */
    private fun showPairingPrompt() {
        if (hasPairing()) return
        if (prefs.getBoolean(KEY_PAIRING_PROMPT_DISMISSED, false)) return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.pairing_modal_title)
            .setMessage(R.string.pairing_modal_message)
            .setPositiveButton(R.string.pairing_modal_scan_qr) { _, _ -> onScanClicked() }
            .setNeutralButton(R.string.pairing_modal_cancel) { _, _ ->
                // B-11：此前空 handler 不持久化，冷启每次都弹；写 KEY 后冷启不再打扰。
                prefs.edit().putBoolean(KEY_PAIRING_PROMPT_DISMISSED, true).apply()
            }
            .setCancelable(true)
            .show()
    }

    private fun hasPairing(): Boolean = !authStoreSafeBase().isNullOrEmpty() && !authStore.deviceToken.isNullOrEmpty()

    private fun showConsentPage() {
        consentOverlay.visibility = View.VISIBLE
        webView.visibility = View.GONE
        emptyState.visibility = View.GONE
        hideWebLoading()
    }

    private fun hideOverlays() {
        consentOverlay.visibility = View.GONE
        webView.visibility = View.VISIBLE
        emptyState.visibility = View.GONE
        hideKeyboard()
    }

    /** 收起软键盘并清除输入框焦点（P1-3：避免配对后键盘遮挡主界面）。 */
    private fun hideKeyboard() {
        val imm = getSystemService(INPUT_METHOD_SERVICE) as? InputMethodManager ?: return
        val focus = currentFocus
        if (focus != null) {
            focus.clearFocus()
            imm.hideSoftInputFromWindow(focus.windowToken, 0)
        } else {
            imm.hideSoftInputFromWindow(webView.windowToken, 0)
        }
    }

    private fun openAccessibilitySettings() {
        val component = ComponentName(this, AccessibilityServiceImpl::class.java)
        try {
            // 直接跳到本服务的详情页，省得用户在列表里找；部分 ROM 不支持时退回总列表。
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startActivity(
                    Intent("android.settings.ACCESSIBILITY_DETAILS_SETTINGS")
                        .putExtra(Intent.EXTRA_COMPONENT_NAME, component.flattenToString()),
                )
            } else {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            }
        } catch (e: Exception) {
            try {
                startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
            } catch (e2: Exception) {
                startActivity(Intent(Settings.ACTION_SETTINGS))
            }
        }
    }

    /** 健康卡自检：无障碍授权三态分类（已绑定 / 授权被清空 / 在列未绑定 / 从未开启）。 */
    private fun a11yHealthState(): A11yAuthHealth.State {
        val component = ComponentName(this, AccessibilityServiceImpl::class.java)
        val enabled =
            Settings.Secure
                .getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
                .orEmpty()
        val full = component.flattenToString()
        val short = component.flattenToShortString()
        val listed = enabled.split(":").any {
            it.equals(full, ignoreCase = true) || it.equals(short, ignoreCase = true)
        }
        // 绑定真相：AccessibilityManager 返回系统当前实际绑定的无障碍服务列表。
        val bound = (getSystemService(ACCESSIBILITY_SERVICE) as? AccessibilityManager)
            ?.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK)
            ?.any { info ->
                val si = info.resolveInfo?.serviceInfo ?: return@any false
                si.packageName == packageName && si.name == AccessibilityServiceImpl::class.java.name
            } ?: false
        val everBound = prefs.getBoolean(SecurePrefsProvider.KEY_A11Y_EVER_BOUND, false)
        return A11yAuthHealth.classify(listed, bound, everBound)
    }

    // ---------- 扫码 / 深链一键配对 ----------

    /** Android 13+ 弹通知需运行时授权；低版本 manifest 声明即够。拒绝不影响其它功能。 */
    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        try {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
        } catch (_: Exception) {
            // 权限弹窗被系统限制时静默跳过，show_notification 会以 Fail 返回给上层。
        }
    }

    private fun onScanClicked() {
        // B-8：重新扫码时收起上一轮的配对失败错误卡。
        if (::pairingErrorCard.isInitialized) pairingErrorCard.visibility = View.GONE
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
            != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQ_CAMERA)
            return
        }
        launchScanner()
    }

    private fun launchScanner() {
        try {
            IntentIntegrator(this)
                .setDesiredBarcodeFormats(IntentIntegrator.QR_CODE)
                .setPrompt(getString(R.string.pairing_scan_prompt))
                .setBeepEnabled(false)
                .setCaptureActivity(QrScanActivity::class.java)
                .setOrientationLocked(true)
                .initiateScan()
        } catch (e: Exception) {
            Toast.makeText(this, getString(R.string.pairing_scan_no_camera), Toast.LENGTH_SHORT).show()
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_CAMERA && grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        ) {
            // 授权成功清掉「拒绝过一次」记录，下次误拒还能拿到系统弹窗。
            prefs.edit().putBoolean(KEY_CAMERA_DENIED_ONCE, false).apply()
            launchScanner()
        } else if (requestCode == REQ_CAMERA) {
            // B-10：一次拒绝 Toast 提示；二次拒绝说明系统已静默拉黑，弹「去设置」直达应用详情页。
            if (prefs.getBoolean(KEY_CAMERA_DENIED_ONCE, false)) {
                MaterialAlertDialogBuilder(this)
                    .setTitle(R.string.pairing_camera_denied_title)
                    .setMessage(R.string.pairing_camera_denied_message)
                    .setPositiveButton(R.string.pairing_camera_open_settings) { _, _ -> openAppDetails() }
                    .setNegativeButton(android.R.string.cancel, null)
                    .show()
            } else {
                prefs.edit().putBoolean(KEY_CAMERA_DENIED_ONCE, true).apply()
                Toast.makeText(this, getString(R.string.pairing_scan_no_camera), Toast.LENGTH_SHORT).show()
            }
        }
        // REQ_POST_NOTIFICATIONS：允许/拒绝都不打断主流程；拒绝时 show_notification 会明确报错。
    }

    override fun onActivityResult(
        requestCode: Int,
        resultCode: Int,
        data: Intent?,
    ) {
        if (requestCode == REQ_FILE_CHOOSER) {
            handleFileChooserResult(resultCode, data)
            return
        }
        val result = IntentIntegrator.parseActivityResult(requestCode, resultCode, data)
        if (result != null) {
            val contents = result.contents
            if (contents.isNullOrEmpty()) {
                // B-10：扫码取消/返回空内容给出明确提示，不再静默无反馈。
                Toast.makeText(this, getString(R.string.pairing_scan_cancelled), Toast.LENGTH_SHORT).show()
                return
            }
            if (!applyPairingLink(contents)) {
                Toast.makeText(this, getString(R.string.pairing_scan_invalid), Toast.LENGTH_LONG).show()
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    /** 处理通知点击与 dshmobile://pair/?base=...&code=... 深链（冷启动 onNewIntent 与扫码共用）。 */
    private fun handleIncomingIntent(intent: Intent) {
        // 审批通知直达个人智能体页对应审批；没有 extra 的老通知维持原有会话跳转。
        if (intent.getStringExtra(PhoneNotify.EXTRA_AGENT_PAGE) == PhoneNotify.AGENT_PAGE_APPROVAL) {
            val approvalId = intent.getStringExtra(PhoneNotify.EXTRA_APPROVAL_ID)?.trim().orEmpty()
            intent.removeExtra(PhoneNotify.EXTRA_AGENT_PAGE)
            intent.removeExtra(PhoneNotify.EXTRA_APPROVAL_ID)
            if (approvalId.isNotEmpty()) {
                openPersonalAgent(approvalId)
                return
            }
        }
        // PC 事件通知 / show_notification 都带 sessionId：点通知直接跳到对应会话。
        val jumpSessionId = intent.getStringExtra(PhoneNotify.EXTRA_SESSION_ID)?.trim().orEmpty()
        if (jumpSessionId.isNotEmpty()) {
            intent.removeExtra(PhoneNotify.EXTRA_SESSION_ID)
            jumpToSession(jumpSessionId)
            return
        }
        val data = intent.data ?: return
        if (!applyPairingLink(data.toString())) {
            // 非配对深链忽略（不打扰用户）
        }
    }

    /** 打开原生个人智能体页；approvalId 非空时定位到对应审批卡。 */
    private fun openPersonalAgent(approvalId: String? = null): Boolean =
        try {
            startActivity(
                Intent(this, PersonalAgentActivity::class.java).apply {
                    if (!approvalId.isNullOrBlank()) putExtra(PhoneNotify.EXTRA_APPROVAL_ID, approvalId)
                },
            )
            true
        } catch (_: Exception) {
            false
        }

    /** 解析深链，回填 base + 一次性连接码，并在条件具备时自动配对。
     *  兼容三种扫码内容：
     *   1) dshmobile://pair/?base=..&code=NNNNNN —— 一键深链（推荐，直接自动配对）
     *   2) https://host/.../plugins/dsh-mobile-bridge/pair —— 旧版地址二维码（回填 base，提示手动输连接码）
     *   3) https://host/.../pair?base=..&code=NNNNNN —— URL 形式深链（回填并配对） */
    private fun applyPairingLink(raw: String): Boolean {
        // 不用 Uri.getQueryParameter：一键深链是 dshmobile://pair/?base=..&code=..，
        // 层级式 URI 的 authority 之后的参数会被 Uri 丢掉，code 永远解析成 null，
        // 于是扫码/深链被误判成「旧版纯地址二维码」，永远配不上对。
        val parsed = PairingLinkValidator.parse(raw) { android.net.Uri.decode(it) }
        if (parsed != null) {
            val base = normalizeBase(parsed.base) ?: return false
            scannedBase = base
            scannedCode = parsed.code
            pendingAutoPair = true
            if (!prefs.getBoolean(KEY_CONSENT_GIVEN, false)) {
                showConsentPage()
            } else {
                hideOverlays()
                refreshBanners()
                maybeAutoPair()
            }
            return true
        }
        // 旧版纯地址二维码（无一次性连接码）：提示改用电脑「一键配对」二维码。
        if (PairingLinkValidator.isLegacyPairUrl(raw)) {
            Toast.makeText(this, getString(R.string.pairing_scan_legacy_url), Toast.LENGTH_LONG).show()
            return true
        }
        return false
    }

    private fun maybeAutoPair() {
        if (!pendingAutoPair) return
        if (!prefs.getBoolean(KEY_CONSENT_GIVEN, false)) return
        pendingAutoPair = false
        // 配对本身不依赖无障碍；开启与否只影响后续模拟点击，用 Banner 提醒即可
        // P0-1：深链/扫码配对不再静默执行 —— 即便用户此前已同意使用须知，每次配对
        // 都必须弹确认框并明确展示目标主机，防恶意深链把手机静默配到攻击者服务器。
        confirmPairingTarget()
    }

    /** P0-1：配对前确认目标主机。主机名取不到时拒绝自动配对（fail-closed）。 */
    private fun confirmPairingTarget() {
        val base = scannedBase?.let { normalizeBase(it) }
        if (base == null) {
            Toast.makeText(this, getString(R.string.pairing_invalid_url), Toast.LENGTH_SHORT).show()
            return
        }
        val host = try {
            Uri.parse(base).host ?: ""
        } catch (_: Exception) {
            ""
        }
        if (host.isEmpty()) {
            Toast.makeText(this, getString(R.string.pairing_invalid_url), Toast.LENGTH_SHORT).show()
            return
        }
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.pairing_confirm_title)
            .setMessage(getString(R.string.pairing_confirm_message, host, "android-phone"))
            .setPositiveButton(R.string.pairing_confirm_ok) { _, _ -> performPairing() }
            .setNegativeButton(R.string.pairing_confirm_cancel, null)
            .setCancelable(true)
            .show()
    }

    /** 扫码配对：POST /pair（一次性 code），从 303 的 Set-Cookie 提取 dmb 令牌。 */
    private fun performPairing() {
        if (pairingInFlight) return
        val base = scannedBase?.let { normalizeBase(it) }
        val code = scannedCode?.trim().orEmpty()
        if (base == null) {
            showPairingError(getString(R.string.pairing_invalid_url))
            return
        }
        if (!code.matches(Regex("^\\d{6}$"))) {
            // B-8：过期/非法连接码改为页面内联错误卡 +「重新扫码」直达扫码入口。
            showPairingError(getString(R.string.pairing_code_expired))
            return
        }
        val name = "android-phone"
        pairingInFlight = true
        // B-8：配对进行中给可见状态（不可取消的轻量进度框）；重复触发已被 pairingInFlight 挡住。
        showPairingProgress()
        scope.launch(Dispatchers.IO) {
            var result: PairResult = PairResult.Failure(getString(R.string.pairing_failed))
            try {
                val url = base + "/plugins/dsh-mobile-bridge/pair"
                val form =
                    FormBody
                        .Builder()
                        .add("name", name)
                        .add("code", code)
                        .build()
                // 关键：/pair 成功返回 303，OkHttp 默认会跟随重定向而丢失 Set-Cookie
                val client =
                    OkHttpClient
                        .Builder()
                        .followRedirects(false)
                        .followSslRedirects(false)
                        .build()
                val request =
                    Request
                        .Builder()
                        .url(url)
                        .header("User-Agent", "dsh-mobile-bridge-android")
                        .post(form)
                        .build()
                client.newCall(request).execute().use { response ->
                    result =
                        when (response.code) {
                            303 -> {
                                val token =
                                    response
                                        .headers("set-cookie")
                                        .firstNotNullOfOrNull { cookie ->
                                            Regex("""(?:^|;\s*)$DEVICE_COOKIE=([^;]+)""")
                                                .find(cookie)
                                                ?.groupValues
                                                ?.get(1)
                                                ?.takeIf { it.isNotEmpty() }
                                        }
                                if (token != null) PairResult.Success(token) else PairResult.Failure(getString(R.string.pairing_failed))
                            }

                            403, 404, 410 -> {
                                PairResult.Failure(getString(R.string.pairing_code_expired))
                            }

                            429 -> {
                                PairResult.Failure(getString(R.string.pairing_failed) + "（设备数已满或尝试过多）")
                            }

                            else -> {
                                PairResult.Failure(getString(R.string.pairing_failed) + "（HTTP ${response.code}）")
                            }
                        }
                }
            } catch (e: Exception) {
                result = PairResult.Failure(getString(R.string.pairing_failed) + "：${e.message}")
            }
            when (result) {
                is PairResult.Success -> {
                    authStore.deviceToken = (result as PairResult.Success).token
                    authStore.publicBase = base
                    // 重新绑定成功才解除本地未绑定 flag，恢复自动/恢复连接。
                    ConnectionController.setLocalUnbound(false)
                    withContext(Dispatchers.Main) {
                        pairingInFlight = false
                        hidePairingProgress()
                        hidePairingError()
                        Toast.makeText(this@MainActivity, getString(R.string.pairing_success), Toast.LENGTH_SHORT).show()
                        scannedCode = null
                        hideOverlays()
                        refreshBanners()
                        connectNow()
                    }
                }

                is PairResult.Failure -> {
                    val msg = (result as PairResult.Failure).message
                    withContext(Dispatchers.Main) {
                        pairingInFlight = false
                        // B-8：失败不再只甩一个 Toast——空态页内联错误卡展示原因 +「重新扫码」。
                        hidePairingProgress()
                        showPairingError(msg)
                    }
                }
            }
        }
    }

    private fun normalizeBase(raw: String): String? {
        if (!raw.startsWith("http://") && !raw.startsWith("https://")) return null
        return try {
            val uri = Uri.parse(raw)
            if (uri.host.isNullOrEmpty()) null else raw.trimEnd('/')
        } catch (_: Exception) {
            null
        }
    }

    /** B-8：配对进行中——不可取消的轻量进度框，明确「正在连接」状态。 */
    private fun showPairingProgress() {
        hidePairingProgress()
        val view = layoutInflater.inflate(R.layout.view_pairing_progress, null, false)
        pairingProgressDialog =
            MaterialAlertDialogBuilder(this)
                .setView(view)
                .setCancelable(false)
                .create()
        pairingProgressDialog?.show()
    }

    private fun hidePairingProgress() {
        pairingProgressDialog?.dismiss()
        pairingProgressDialog = null
    }

    /**
     * B-8：配对失败——空态页内联错误卡展示失败原因，「重新扫码」按钮直达扫码入口；
     * 未配对态顺带确保空态页可见（深链路径会把它藏掉）。
     */
    private fun showPairingError(message: String) {
        if (!::pairingErrorCard.isInitialized) return
        if (!hasPairing()) {
            emptyState.visibility = View.VISIBLE
            webView.visibility = View.GONE
            hideWebLoading()
        }
        pairingErrorTitle.setText(R.string.pairing_error_title)
        pairingErrorMessage.text = message
        pairingErrorCard.visibility = View.VISIBLE
    }

    private fun hidePairingError() {
        if (::pairingErrorCard.isInitialized) pairingErrorCard.visibility = View.GONE
    }

    private sealed class PairResult {
        data class Success(
            val token: String,
        ) : PairResult()

        data class Failure(
            val message: String,
        ) : PairResult()
    }

    private fun initializeConnection() {
        if (!hasPairing()) {
            webView.loadDataWithBaseURL(
                null,
                "<html><body style=\"font-family:sans-serif;padding:24px;text-align:center\"><h2>DSH Mobile Bridge</h2><p>请扫描电脑上的一键配对二维码完成连接。</p></body></html>",
                "text/html",
                "UTF-8",
                null,
            )
            return
        }
        connectNow()
    }

    /**
     * 切换连接通道（手动 / PC 下发 / 选路共用）：委托进程级 Controller。
     * 白名单校验、断旧 WS、重建连接、WebView 重载时机都在 Controller 内完成。
     */
    internal fun switchToChannel(
        rawBase: String,
        label: String = "",
    ): Boolean = ConnectionController.switchToChannel(rawBase, label)

    /** 连续失败后的自动容灾：委托 Controller，Activity 被回收后容灾不中断。 */
    private fun failoverToNextChannel(): Boolean = ConnectionController.failoverToNextChannel()

    private data class RefreshRepairResult(
        val switched: Boolean,
        val ok: Boolean,
        val detail: String,
    )

    /**
     * 顶栏刷新时调用 PC 自愈端点：修隧道 → 拿最新通道列表 → 必要时切回局域网。
     * 失败不抛异常、不打断原有「重连 + 重载」四步。
     */
    private suspend fun repairConnectionOnRefresh(): RefreshRepairResult =
        withContext(Dispatchers.IO) {
            val base = authStoreSafeBase() ?: return@withContext RefreshRepairResult(false, false, "")
            val token = authStore.deviceToken ?: return@withContext RefreshRepairResult(false, false, "")
            val url = base.trimEnd('/') + "/plugins/dsh-mobile-bridge/repair"
            try {
                val client =
                    OkHttpClient
                        .Builder()
                        .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                        .readTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
                        .callTimeout(35, java.util.concurrent.TimeUnit.SECONDS)
                        .build()
                val request =
                    Request
                        .Builder()
                        .url(url)
                        .header("Cookie", "$DEVICE_COOKIE=$token")
                        .header("User-Agent", "dsh-mobile-bridge-android")
                        .post(FormBody.Builder().build())
                        .build()
                client.newCall(request).execute().use { response ->
                    val body = response.body?.string().orEmpty()
                    if (!response.isSuccessful) {
                        return@withContext RefreshRepairResult(false, false, "HTTP ${response.code}")
                    }
                    val json = org.json.JSONObject(body)
                    val channels = ChannelStore.parse(json.optJSONArray("channels")?.toString())
                    val lanBase = ChannelStore.normalize(json.optString("lanBase"))
                    val currentBase = ChannelStore.normalize(authStore.publicBase)
                    val ok = json.optBoolean("ok", false)
                    val changed = json.optBoolean("changed", false)
                    val reachable = json.optBoolean("reachable", false)
                    val detail =
                        when {
                            reachable && changed -> getString(R.string.topbar_repair_ok)
                            reachable -> getString(R.string.topbar_repair_reachable)
                            else -> getString(R.string.topbar_repair_fail)
                        }
                    val shouldSwitch =
                        lanBase != null && lanBase != currentBase &&
                            ChannelStore.isAllowed(channels, lanBase) &&
                            (!reachable || ChannelStore.parse(channels.toString()).none { it.base == currentBase })
                    withContext(Dispatchers.Main) {
                        if (channels.isNotEmpty()) authStore.channelsJson = ChannelStore.serialize(channels)
                        if (shouldSwitch) {
                            switchToChannel(lanBase!!, ChannelLabel.shortLabel("lan"))
                        } else {
                            renderChannelChip()
                        }
                    }
                    RefreshRepairResult(shouldSwitch, ok, detail)
                }
            } catch (e: Exception) {
                Log.w("MainActivity", "repair on refresh failed: ${e.message}")
                RefreshRepairResult(false, false, getString(R.string.topbar_repair_fail))
            }
        }

    /** 建立控制连接：全部委托进程级 ConnectionController（WS/服务/网络选路都在那里）。 */
    private fun connectNow() {
        ConnectionController.connect(this)
    }

    /**
     * 同步设备 cookie 后 load Web UI。
     *
     * 复盘：原先每次 WS 重连的 CONNECTING 回调都会走 loadWebUi → loadUrl，冷启动被放大到 ~18s，
     * 重连越多白屏越久。现在交给 [WebUiLoadPolicy]：同 base 一律信任现存页面（WS 重连/热启
     * 回前台不重载、秒出），只有换 base 或 force（重试/切换通道/换绑/软恢复/死页兜底）才真的 loadUrl。
     */
    private fun loadWebUi(force: Boolean = false) {
        val urlPresent = ::webView.isInitialized && webView.url != null
        if (!force && webUiReady && !renderProcessDead && !webLoadFailed && urlPresent) {
            // 热启信任现存页面：页面活着就完全不碰 WebView；WS 断连走顶栏 + 页面内 SSE 自愈。
            StartupInstrument.mark("webui.hotResume.keepAlive")
            Log.i(TAG, "webui hotResume keepAlive url=${webView.url}")
            return
        }
        val base = authStoreSafeBase() ?: return
        val token = authStore.deviceToken ?: return
        val decision =
            WebUiLoadPolicy.decide(
                base = base,
                lastLoadedBase = webUiLastLoadedBase,
                lastLoadAt = webUiLastLoadAt,
                now = android.os.SystemClock.elapsedRealtime(),
                force = force || renderProcessDead || webLoadFailed || (webUiReady && !urlPresent),
            )
        if (!decision.loadNow && decision.reloadDelayMs <= 0L) return
        webView.visibility = View.VISIBLE
        if (decision.showOverlay) showWebLoading()
        val doLoad =
            Runnable {
                webUiReloadRunnable = null
                performWebUiLoad(base, token)
            }
        cancelWebUiReload()
        if (decision.loadNow) {
            doLoad.run()
        } else {
            webUiReloadRunnable = doLoad
            webView.postDelayed(doLoad, decision.reloadDelayMs)
        }
    }

    private fun performWebUiLoad(
        base: String,
        token: String,
    ) {
        val generation = ++webUiLoadGeneration
        val cookie =
            buildString {
                append("$DEVICE_COOKIE=$token; Path=/; HttpOnly; SameSite=Lax")
                if (base.startsWith("https://")) append("; Secure")
            }

        cancelWebLoadTimers()
        webLoadFailed = false
        renderProcessDead = false
        webUiLastLoadedBase = base
        webUiLastLoadAt = android.os.SystemClock.elapsedRealtime()
        webView.visibility = View.VISIBLE
        StartupInstrument.mark("webui.cookie.set.start[$generation]")

        fun startLoad() {
            if (generation != webUiLoadGeneration || webUiLoadStartedGeneration == generation) return
            webUiLoadStartedGeneration = generation
            StartupInstrument.mark("webui.loadUrl[$generation]")
            webView.stopLoading()
            webView.loadUrl(base)
        }

        try {
            // 必须在 loadUrl 前同步写入 cookie：回调版 setCookie 不保证先于 250ms
            // 兜底触发，切到公网等新域名时可能无凭证加载出 401 空白页。
            // 这里不再 flush()，下次冷启动仍会在 loadUrl 前重新 setCookie。
            CookieManager.getInstance().setCookie(base, cookie)
        } catch (_: Exception) {
            Log.w(TAG, "setCookie failed for web UI base")
            // 部分 ROM 的 CookieManager 可能拒绝；WS 控制通道仍可用。
        }
        startLoad()
    }

    private fun cancelWebUiReload() {
        webUiReloadRunnable?.let { webView.removeCallbacks(it) }
        webUiReloadRunnable = null
    }

    /**
     * 顶栏文案是两维的：连接状态 × 是否真能操作手机。
     *
     * 只显示「已连接」会误导 —— 无障碍没开时 AI 根本点不动手机，用户看到绿灯却
     * 发现工具全失败。所以连接成功时再看无障碍：开了才是绿「可操作手机」，
     * 没开是黄「无障碍未开启」，让用户在顶栏就知道差哪一步。
     */
    private fun topBarStatusOf(status: WebSocketManager.ConnectionStatus): Pair<Int, Int> =
        when {
            status == WebSocketManager.ConnectionStatus.CONNECTED && a11yHealthState() == A11yAuthHealth.State.BOUND -> {
                R.string.status_operable to R.color.success
            }

            status == WebSocketManager.ConnectionStatus.CONNECTED -> {
                R.string.status_connected_no_a11y to R.color.warning
            }

            status == WebSocketManager.ConnectionStatus.DISCONNECTED -> {
                R.string.status_disconnected to R.color.error
            }

            status == WebSocketManager.ConnectionStatus.CONNECTING -> {
                R.string.status_connecting to R.color.warning
            }

            else -> {
                R.string.status_reconnecting to R.color.warning
            }
        }

    private fun renderTopBarStatus(status: WebSocketManager.ConnectionStatus) {
        lastConnectionStatus = status
        val (text, color) = topBarStatusOf(status)
        statusText.text = getString(text)
        (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
            ?.setColor(ContextCompat.getColor(this, color))
    }

    /** DMB-025：顶栏「当前通道」胶囊。未绑定整体隐藏；其余状态显示可可靠判断的短标签。 */
    private fun renderChannelChip() {
        if (!::channelChip.isInitialized) return
        if (localUnbound || !hasPairing()) {
            channelChip.visibility = View.GONE
            topBarRefresh.isEnabled = false
            return
        }
        channelChip.visibility = View.VISIBLE
        channelChip.text =
            ChannelLabel.forCurrent(
                ChannelStore.parse(authStore.channelsJson),
                authStore.publicBase,
            )
        topBarRefresh.isEnabled = !topBarRefreshRunning
    }

    /**
     * DMB-025：顶栏刷新按钮 = 软恢复，不杀进程、不清缓存、不重新配对、不弹 banner。
     * 顺序：自愈 → 校验/切换通道 → 强制重连 WS → 重载 WebView → 重拉会话列表。
     * 自愈失败不中断后续软恢复；按钮置灰 + 图标旋转，避免连点叠加任务。
     */
    private fun runTopBarRefresh() {
        if (topBarRefreshRunning || localUnbound || !hasPairing()) return
        topBarRefreshRunning = true
        topBarRefresh.isEnabled = false
        topBarRefreshNote = null
        statusText.text = getString(R.string.topbar_refresh_running)
        topBarRefreshAnimation =
            RotateAnimation(
                0f,
                360f,
                Animation.RELATIVE_TO_SELF,
                0.5f,
                Animation.RELATIVE_TO_SELF,
                0.5f,
            ).apply {
                duration = 900
                repeatCount = Animation.INFINITE
            }
        topBarRefresh.startAnimation(topBarRefreshAnimation)

        // 00 先让 PC 自愈（修隧道 + 刷新通道）；无论成功与否都继续软恢复四步。
        // 兜底 finish：PC 端无响应时最长转 36s，正常路径会提前 finish。
        topBarRefresh.removeCallbacks(topBarRefreshRunnable)
        topBarRefresh.postDelayed(topBarRefreshRunnable, 36_000L)
        scope.launch(Dispatchers.IO) {
            val repaired = repairConnectionOnRefresh()
            withContext(Dispatchers.Main) {
                topBarRefreshNote = repaired.detail
                // 自愈若未切通道，仍拉一次最新通道列表（Controller 内部会评估选路）。
                if (!repaired.switched) ConnectionController.refreshChannelsNow()
                ConnectionController.forceReconnect("user-refresh")
                loadWebUi(force = true)
                refreshNativeSessions(force = true)
                finishTopBarRefresh()
            }
        }
    }

    private fun finishTopBarRefresh() {
        topBarRefresh.removeCallbacks(topBarRefreshRunnable)
        topBarRefreshAnimation?.let {
            it.cancel()
            topBarRefresh.clearAnimation()
        }
        topBarRefreshAnimation = null
        topBarRefreshRunning = false
        renderChannelChip()
        if (!localUnbound && hasPairing()) {
            renderTopBarStatus(lastConnectionStatus)
            val note = topBarRefreshNote
            val text =
                if (note.isNullOrEmpty()) {
                    getString(
                        R.string.topbar_refresh_done,
                    )
                } else {
                    "$note · ${getString(R.string.topbar_refresh_done)}"
                }
            Toast.makeText(this, text, Toast.LENGTH_SHORT).show()
        }
        topBarRefreshNote = null
    }

    private fun updateStatus(status: WebSocketManager.ConnectionStatus) {
        scope.launch(Dispatchers.Main) {
            // 解绑后残留的 WebSocket 状态回调也不能把「未绑定」改回连接/重连态。
            if (localUnbound) {
                statusText.text = getString(R.string.status_unbound)
                (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
                    ?.setColor(ContextCompat.getColor(this@MainActivity, R.color.error))
                renderChannelChip()
                return@launch
            }
            trackDisconnectForWaitFeedback(status)
            renderTopBarStatus(status)
        }
    }

    /** Controller 推送连接状态（进程级持有后状态回调统一走这里）。 */
    internal fun applyConnectionStatus(status: WebSocketManager.ConnectionStatus) {
        lastConnectionStatus = status
        // B-12：软恢复第 2 步（重连 WS）以真实 CONNECTED 回调打勾。
        if (fallbackRecovering && status == WebSocketManager.ConnectionStatus.CONNECTED) {
            fallbackStepTracker?.markCompleted(1)
            renderRecoverySteps()
        }
        updateStatus(status)
    }

    /** Controller 推送 Web UI 重载：force=true 表示通道 base 变了必须重载。 */
    internal fun applyWebUiBaseChanged(forceReload: Boolean) {
        if (localUnbound) return
        loadWebUi(force = forceReload)
    }

    internal fun applyChannelSwitchRejected() {
        Toast.makeText(this, R.string.channel_switch_rejected, Toast.LENGTH_SHORT).show()
    }

    internal fun applyChannelSwitchOk(label: String) {
        renderChannelChip()
        Toast.makeText(this, getString(R.string.channel_switch_ok, label), Toast.LENGTH_SHORT).show()
    }

    /** 通道列表更新（连接成功后拉取）：刷新顶栏胶囊，蜂窝下可能触发最优网络重选。 */
    internal fun applyChannelsUpdated() {
        renderChannelChip()
    }

    override fun onStart() {
        super.onStart()
        if (!firstOnStartSeen) {
            // 首次 onStart 紧接 onCreate；把绑定也挪到首帧之后，给首帧让路。
            firstOnStartSeen = true
            pendingControllerBind = true
        } else {
            ConnectionController.bind(this)
            maybeRequestIgnoreBatteryOptimizations()
        }
    }

    /** 首帧已经绘制后再做连接绑定/建连，避免 FGS/WS/NetworkMonitor 抢冷启动主线程。 */
    private fun runDeferredStartupAfterFirstFrame() {
        StartupInstrument.mark("deferredStartup.start")
        if (pendingControllerBind) {
            pendingControllerBind = false
            ConnectionController.bind(this)
        }
        if (pendingConnectionStart) {
            pendingConnectionStart = false
            initializeConnection()
        }
        maybeRequestIgnoreBatteryOptimizations()
        StartupInstrument.mark("deferredStartup.done")
    }

    /** 是否真正退过一次后台——冷启动的首个 onResume 不做恢复探测。 */
    private var wasBackgroundedOnce = false

    override fun onStop() {
        super.onStop()
        wasBackgroundedOnce = true
        // 只摘观察者，不断连接：后台保活由 ConnectionService + ConnectionController 负责。
        ConnectionController.unbind(this)
    }

    override fun onDestroy() {
        // 页面销毁时若有未消费的文件选择请求，必须给一次 null，避免调用方永久挂起。
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        ConnectionController.unbind(this)
        scope.cancel()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }

    /**
     * 后台保活第一步：首次进入后台前征询「忽略电池优化」。
     * 用户拒绝后不再反复弹（KEY_BG_BATTERY_PROMPT_SHOWN），设置页 Banner 仍可手动开启。
     */
    private fun maybeRequestIgnoreBatteryOptimizations() {
        if (prefs.getBoolean(KEY_BG_BATTERY_PROMPT_SHOWN, false)) return
        if (isIgnoringBatteryOptimizations()) return
        prefs.edit().putBoolean(KEY_BG_BATTERY_PROMPT_SHOWN, true).apply()
        try {
            startActivity(
                Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:$packageName"),
                ),
            )
        } catch (_: Exception) {
            // ROM 不支持直达页时静默跳过：Banner 里仍保留手动入口。
        }
    }

    override fun onResume() {
        super.onResume()
        // 无障碍未开启只刷新顶部 Banner，不再强制跳转到引导页打断主流程
        refreshBanners()
        // 冷启动/被系统回收后重建时，onCreate 里的「同意须知」分支会盖掉深链带来的
        // pendingAutoPair（或弹窗把空态页藏起来）。回到前台补一次自动配对，
        // 保证「扫码/深链 → 配对成功」不依赖用户再点一次按钮。
        if (pendingAutoPair && prefs.getBoolean(KEY_CONSENT_GIVEN, false)) {
            hideOverlays()
            refreshBanners()
            maybeAutoPair()
        }
        // 热启恢复探测：后台冻结期间 socket 可能已被 ROM 悄悄掐断但状态仍是假 CONNECTED。
        // 不等心跳双 pong（~40s）再退避重连——退到过一次后台后首次回前台立刻判定：
        // 非 CONNECTED、或最近 60s 无任何 WS 活动（僵尸连接），就地 forceReconnect（跳过 backoff，
        // 一次到 CONNECTED，页面不动）；连接新鲜的正常热启完全不触发。
        if (wasBackgroundedOnce) {
            wasBackgroundedOnce = false
            val manager = ConnectionController.wsManager
            if (manager != null) {
                val stale =
                    SystemClock.elapsedRealtime() - manager.lastActivityElapsedMs() > 60_000L
                if (ConnectionController.lastStatus != WebSocketManager.ConnectionStatus.CONNECTED || stale) {
                    ConnectionController.forceReconnect("resume-probe")
                }
            }
        }
    }
}
