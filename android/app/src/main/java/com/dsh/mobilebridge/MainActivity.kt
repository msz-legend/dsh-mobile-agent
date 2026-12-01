// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.animation.Animation
import android.view.animation.RotateAnimation
import android.view.accessibility.AccessibilityManager
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.ConsoleMessage
import android.webkit.WebChromeClient.FileChooserParams
import android.webkit.JavascriptInterface
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.dsh.mobilebridge.control.WebSocketManager
import com.dsh.mobilebridge.control.ChannelStore
import com.dsh.mobilebridge.control.Channel
import com.dsh.mobilebridge.control.ChannelLabel
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.zxing.integration.android.IntentIntegrator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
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
    private lateinit var accessibilityBanner: View
    private lateinit var accessibilityBannerSummary: TextView
    private lateinit var accessibilityBannerDetails: LinearLayout
    private lateinit var accessibilityBannerChevron: TextView
    private val setupRows = mutableListOf<SetupRowBinding>()
    private lateinit var emptyState: View
    private lateinit var webLoadOverlay: View
    private lateinit var webLoadMessage: TextView
    private lateinit var webLoadProgress: ProgressBar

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

    // 冷启动收敛：同一 base 只 load 一次，WS 重连抖动不再反复 loadUrl（策略见 WebUiLoadPolicy）。
    private var webUiLastLoadedBase: String? = null
    private var webUiLastLoadAt = 0L
    private var webUiReloadRunnable: Runnable? = null

    // 文件上传：一次选择只对应一个 callback，新请求/取消都只回调一次。
    private var filePathCallback: ValueCallback<Array<Uri>>? = null

    // Web 端解绑后的本地防线：只用内存 flag，不删除/改写 SharedPreferences；重新配对时清除。
    private var localUnbound = false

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
    private var wsManager: WebSocketManager? = null
    private var networkMonitor: com.dsh.mobilebridge.control.NetworkMonitor? = null
    private var executor: AccessibilityInstructionExecutor? = null
    private val pending = com.dsh.mobilebridge.control.PendingInstructionStore()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var pairingInFlight = false
    private var pendingAutoPair = false

    private data class SetupRowBinding(
        val dot: TextView,
        val status: TextView,
        val done: CheckBox,
        val action: MaterialButton
    )

    companion object {
        private const val PREFS_NAME = "dsh_mobile_bridge_prefs"
        private const val KEY_CONSENT_GIVEN = "consent_given"
        private const val KEY_A11Y_PROMPT_DISMISSED = "a11y_prompt_dismissed"
        private const val KEY_AUTOSTART_CONFIRMED = "autostart_confirmed"
        private const val KEY_BG_LOCK_CONFIRMED = "bg_lock_confirmed"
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
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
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

        initViews()
        initPreferences()
        requestNotificationPermissionIfNeeded()
        setupWebView()
        checkFirstLaunch()
        // 深链冷启动：dshmobile://pair/?base=...&code=...
        intent?.let { handleIncomingIntent(it) }
        StartupInstrument.mark("activity.onCreate.end")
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
        accessibilityBanner = findViewById(R.id.accessibilityBanner)
        accessibilityBannerSummary = findViewById(R.id.accessibilityBannerSummary)
        accessibilityBannerDetails = findViewById(R.id.accessibilityBannerDetails)
        accessibilityBannerChevron = findViewById(R.id.accessibilityBannerChevron)
        emptyState = findViewById(R.id.emptyState)
        webLoadOverlay = findViewById(R.id.webLoadOverlay)
        nativeFirstFrame = findViewById(R.id.nativeFirstFrame)
        nativeSessionList = findViewById(R.id.nativeSessionList)
        nativeSessionsHint = findViewById(R.id.nativeSessionsHint)
        nativeSessionsRetry = findViewById(R.id.nativeSessionsRetry)
        nativeSessionsRetry.setOnClickListener { refreshNativeSessions(force = true) }
        // 覆盖层只用于视觉遮挡加载态，绝不能吃掉 WebView 表单/按钮的点击事件。
        webLoadOverlay.isClickable = false
        webLoadOverlay.isFocusable = false
        webLoadMessage = findViewById(R.id.webLoadMessage)
        webLoadProgress = findViewById(R.id.webLoadProgress)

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

        // 空态页扫码按钮（唯一配对入口）：persistent，替代白屏
        findViewById<MaterialButton>(R.id.emptyScanButton).setOnClickListener { onScanClicked() }

        // WebView 加载失败后的显式重试：重新同步 cookie 再 loadUrl，而不是盲目 reload。
        findViewById<MaterialButton>(R.id.webLoadRetry).setOnClickListener { loadWebUi(force = true) }
        StartupInstrument.logMilestone("initViews done")
    }

    /**
     * 原生首屏：WebView 还没出图时先展示会话列表（缓存 → 实时 RPC）。
     *
     * 只在已配对时启用；未配对仍走空态扫码页。整个过程不阻塞 WebView 加载：
     * 实时拉取失败就静默保留缓存内容，用户点不到列表时也总能点「重新加载」。
     */
    private fun refreshNativeSessions(force: Boolean = false) {
        if (!hasPairing()) return
        if (nativeSessionsShown && !force) return
        if (sessionFetchInFlight && !force) return
        nativeSessionsShown = true
        nativeFirstFrame.visibility = View.VISIBLE
        nativeSessionsRetry.visibility = View.GONE
        nativeSessionsHint.text = getString(R.string.native_sessions_loading)
        renderNativeSessions(SessionCache.recent(SessionCache.load(prefs), System.currentTimeMillis()))
        val base = authStoreSafeBase() ?: return
        val token = authStore.deviceToken ?: return
        sessionFetchInFlight = true
        scope.launch(Dispatchers.IO) {
            val started = android.os.SystemClock.elapsedRealtime()
            try {
                val items = SessionListFetcher.fetch(base, token)
                SessionCache.save(prefs, items)
                val shown = SessionCache.recent(items, System.currentTimeMillis())
                withContext(Dispatchers.Main) {
                    renderNativeSessions(shown)
                    nativeSessionsHint.text = getString(R.string.native_sessions_offline_count, shown.size)
                    StartupInstrument.mark("native.sessions.fetched")
                    StartupInstrument.logMilestone(
                        "native sessions fetched",
                        "count=${shown.size} cost=${android.os.SystemClock.elapsedRealtime() - started}ms",
                    )
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    StartupInstrument.mark("native.sessions.fetchFailed")
                    // 有缓存就继续展示缓存，只在完全没有内容时才提示空态 + 重试，
                    // 避免一次网络抖动把已经画出来的会话列表清掉。
                    val cached = SessionCache.recent(SessionCache.load(prefs), System.currentTimeMillis())
                    renderNativeSessions(cached)
                    if (cached.isEmpty()) {
                        nativeSessionsHint.text = getString(R.string.native_sessions_empty)
                        nativeSessionsRetry.visibility = View.VISIBLE
                    } else {
                        nativeSessionsHint.text =
                            getString(R.string.native_sessions_offline_count, cached.size)
                        nativeSessionsRetry.visibility = View.GONE
                    }
                    StartupInstrument.logMilestone("native sessions fetch failed", e.message)
                }
            } finally {
                sessionFetchInFlight = false
            }
        }
    }

    private fun renderNativeSessions(items: List<SessionCache.SessionSummary>) {
        nativeSessionList.removeAllViews()
        if (items.isEmpty()) {
            val empty = TextView(this).apply {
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
            meta.text = if (item.running) {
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
        val base = authStoreSafeBase() ?: run {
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
        val masterKey = androidx.security.crypto.MasterKey.Builder(this)
            .setKeyScheme(androidx.security.crypto.MasterKey.KeyScheme.AES256_GCM)
            .build()
        prefs = androidx.security.crypto.EncryptedSharedPreferences.create(
            this,
            PREFS_NAME,
            masterKey,
            androidx.security.crypto.EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            androidx.security.crypto.EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
        authStore = DeviceAuthStore(this)
    }

    private fun authStoreSafeBase(): String? = try {
        authStore.publicBase
    } catch (_: Exception) {
        null
    }

    private fun setupWebView() {
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            cacheMode = WebSettings.LOAD_DEFAULT
            loadWithOverviewMode = true
            useWideViewPort = true
        }
        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, url: String?): Boolean {
                url?.let {
                    if (it.startsWith("http://") || it.startsWith("https://")) return false
                    try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(it))) } catch (_: Exception) {}
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                webLoadFailed = false
                StartupInstrument.mark("webview.pageStarted")
                // 新的一次导航：先认为 Web 未就绪，避免把跳转命令写进旧页面。
                if (!isPairUrl(url)) webUiReady = false
                if (isPairUrl(url)) hideWebLoading() else showWebLoading()
            }

            override fun onPageCommitVisible(view: WebView?, url: String?) {
                super.onPageCommitVisible(view, url)
                // 内容开始可见即可撤掉 loading；不再为 cookie 做第二次 reload（会造成二次白屏）。
                // 绑定页尤其不能被遮罩盖住，否则用户点不到「绑定」按钮。
                StartupInstrument.markOnce("webview.firstCommitVisible")
                StartupInstrument.logMilestone("webview first commit visible")
                webUiReady = true
                // 原生首屏在 Web 出图后让位；若用户在此之前点了会话卡，这里补上跳转。
                hideNativeFirstFrame()
                pendingSessionJump?.let {
                    val target = it
                    pendingSessionJump = null
                    applySessionJump(target)
                }
                if (!webLoadFailed || isPairUrl(url)) hideWebLoading()
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (isPairUrl(url)) {
                    hideWebLoading()
                    return
                }
                if (webLoadFailed) {
                    // 超时/错误后页面又自己加载完成时，允许恢复；但刚报错 2 秒内不覆盖错误提示。
                    val recentlyFailed = android.os.SystemClock.elapsedRealtime() - lastWebErrorAt < 2_000L
                    if (recentlyFailed) return
                    webLoadFailed = false
                }
                hideWebLoading()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                // 子资源（图标/字体）失败不应把整页替换成错误页；只处理主文档。
                if (request?.isForMainFrame != true) return
                showWebError(error?.description?.toString())
            }

            override fun onReceivedHttpError(
                view: WebView?,
                request: WebResourceRequest?,
                errorResponse: WebResourceResponse?
            ) {
                super.onReceivedHttpError(view, request, errorResponse)
                if (request?.isForMainFrame != true) return
                val status = errorResponse?.statusCode ?: 0
                showWebError(getString(R.string.web_load_http_error, status))
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            /** <input type=file>：保存 callback，取消/新请求只回调一次，绝不启用 file://。 */
            override fun onShowFileChooser(
                view: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback
                val params = fileChooserParams
                val intent = try {
                    val acceptsMedia = params?.acceptTypes?.any {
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
            // confirm/prompt 保留 WebView 默认行为，避免改变破坏性确认的业务语义。
            override fun onJsAlert(view: WebView?, url: String?, message: String?, result: JsResult?): Boolean {
                runOnUiThread { Toast.makeText(this@MainActivity, message.orEmpty(), Toast.LENGTH_LONG).show() }
                result?.confirm()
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
        webView.addJavascriptInterface(object {
            @JavascriptInterface
            fun onUnbound() {
                runOnUiThread { handleUnboundFromWeb() }
            }

            @JavascriptInterface
            fun openExternal(url: String?): Boolean = openExternalUrl(url)
        }, "DmbNative")
    }

    /** 文件选择结果：任何分支都只把 callback 回调一次；取消/无结果传 null。 */
    private fun handleFileChooserResult(resultCode: Int, data: Intent?) {
        val callback = filePathCallback
        filePathCallback = null
        if (callback == null) return
        if (resultCode != RESULT_OK) {
            callback.onReceiveValue(null)
            return
        }
        val uris = try {
            FileChooserParams.parseResult(resultCode, data)
        } catch (_: Exception) {
            null
        }
        callback.onReceiveValue(uris?.takeIf { it.isNotEmpty() })
    }

    /** Web 端解绑成功：停 WS + 明确「未绑定/离线」态；只改内存 flag，不动 SharedPreferences/网络设置。 */
    private fun handleUnboundFromWeb() {
        if (localUnbound) return
        localUnbound = true
        wsManager?.disconnect()
        wsManager = null
        AccessibilityServiceImpl.eventSender = null
        networkMonitor?.stop()
        networkMonitor = null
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
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (packageManager.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY) == null) {
                false
            } else {
                runOnUiThread { try { startActivity(intent) } catch (_: Exception) {} }
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    /** 服务端返回 401：桌面端已撤销此设备（或 token 过期）。清掉本地凭证回到未配对态，
     *  让用户看到扫码入口，而不是用僵尸 token 无限重连 + WebView 停在「正在加载控制台」。 */
    private fun handleUnauthorized() {
        // 本地凭证全部作废；下次打开就是干净的空态页 + 扫码按钮。
        authStore.deviceToken = null
        authStore.publicBase = null
        authStore.channelsJson = null
        authStore.lastFailoverBase = null
        localUnbound = false // 清掉凭证后不再是「本机主动解绑」，应允许重新扫码配对
        wsManager?.disconnect()
        wsManager = null
        AccessibilityServiceImpl.eventSender = null
        networkMonitor?.stop()
        networkMonitor = null
        statusText.text = getString(R.string.status_unbound)
        (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
            ?.setColor(ContextCompat.getColor(this, R.color.error))
        // 隐藏 WebView、显示持久空态页（含扫码入口），不再 loadWebUi。
        webView.visibility = View.GONE
        hideWebLoading()
        emptyState.visibility = View.VISIBLE
        refreshBanners()
        Toast.makeText(this, "配对已失效，请重新扫码连接", Toast.LENGTH_LONG).show()
    }

    /** 加载态：遮住 WebView，避免冷启动/网络慢时看起来像白屏。 */
    private fun isPairUrl(url: String?): Boolean =
        url?.contains("/plugins/dsh-mobile-bridge/pair", ignoreCase = true) == true

    private fun showWebLoading() {
        cancelWebLoadTimers()
        if (isPairUrl(webView.url) || isPairUrl(webView.originalUrl)) {
            hideWebLoading()
            return
        }
        // 原生首屏已经顶上来了就不要再盖全屏遮罩，否则用户看到的是转圈而不是会话列表。
        if (nativeFirstFrame.visibility == View.VISIBLE) {
            hideWebLoading()
            return
        }
        webLoadOverlay.isClickable = false
        webLoadOverlay.isFocusable = false
        webLoadOverlay.visibility = View.VISIBLE
        webLoadProgress.visibility = View.VISIBLE
        findViewById<MaterialButton>(R.id.webLoadRetry).visibility = View.GONE
        webLoadMessage.text = getString(R.string.web_loading)
        webLoadTimeoutRunnable = Runnable {
            if (!webLoadFailed && webView.originalUrl?.isNotEmpty() == true && webLoadOverlay.visibility == View.VISIBLE) {
                showWebError(getString(R.string.web_load_timeout))
            }
        }
        webView.postDelayed(webLoadTimeoutRunnable, 60_000L)
    }

    /** 错误态：显示原因和重试按钮，不再静默白屏。 */
    private fun showWebError(detail: String?) {
        if (isPairUrl(webView.url) || isPairUrl(webView.originalUrl)) return
        cancelWebLoadTimers()
        webLoadFailed = true
        lastWebErrorAt = android.os.SystemClock.elapsedRealtime()
        webLoadOverlay.visibility = View.VISIBLE
        webLoadProgress.visibility = View.GONE
        findViewById<MaterialButton>(R.id.webLoadRetry).visibility = View.VISIBLE
        webLoadMessage.text = if (detail.isNullOrBlank()) {
            getString(R.string.web_load_failed_generic)
        } else {
            getString(R.string.web_load_failed, detail)
        }
    }

    private fun hideWebLoading() {
        cancelWebLoadTimers()
        webLoadOverlay.visibility = View.GONE
        webLoadProgress.visibility = View.VISIBLE
        findViewById<MaterialButton>(R.id.webLoadRetry).visibility = View.GONE
    }

    private fun cancelWebLoadTimers() {
        webLoadTimeoutRunnable?.let { webView.removeCallbacks(it) }
        webLoadTimeoutRunnable = null
    }

    private fun checkFirstLaunch() {
        if (!prefs.getBoolean(KEY_CONSENT_GIVEN, false)) {
            // 使用须知仅在首次安装展示一次（Play 无障碍政策要求）
            showConsentPage()
        } else {
            // 直接进入主页面，不再每次展示无障碍/配对引导页
            enterMainFlow()
        }
    }

    /**
     * 进入主页面：Web 视图始终可见；无障碍未开启时显示顶部 Banner（不打断）；
     * 未配对时弹窗提醒并提供扫码入口；已配对则建立连接。
     */
    private fun enterMainFlow() {
        hideOverlays()
        refreshBanners()
        if (hasPairing()) {
            emptyState.visibility = View.GONE
            webView.visibility = View.VISIBLE
            refreshNativeSessions()
            initializeConnection()
        } else {
            // P0-1：未配对时展示持久空态页（含扫码/手动按钮），再弹一次引导弹窗
            webView.visibility = View.GONE
            hideWebLoading()
            emptyState.visibility = View.VISIBLE
            showPairingPrompt()
        }
    }

    private fun addSetupRow(titleRes: Int, manual: Boolean): SetupRowBinding {
        val row = layoutInflater.inflate(R.layout.view_setup_item, accessibilityBannerDetails, false)
        row.findViewById<TextView>(R.id.setupItemTitle).setText(titleRes)
        val binding = SetupRowBinding(
            dot = row.findViewById(R.id.setupItemDot),
            status = row.findViewById(R.id.setupItemStatus),
            done = row.findViewById(R.id.setupItemDone),
            action = row.findViewById(R.id.setupItemAction)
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
        val a11yOn = isAccessibilityServiceEnabled()
        val batteryOk = isIgnoringBatteryOptimizations()
        val autostartDone = prefs.getBoolean(KEY_AUTOSTART_CONFIRMED, false)
        val lockDone = prefs.getBoolean(KEY_BG_LOCK_CONFIRMED, false)
        val completed = (if (a11yOn) 1 else 0) + (if (batteryOk) 1 else 0) +
            (if (autostartDone) 1 else 0) + (if (lockDone) 1 else 0)
        val dismissed = prefs.getBoolean(KEY_A11Y_PROMPT_DISMISSED, false)

        if (completed >= 4 && dismissed) {
            prefs.edit().putBoolean(KEY_A11Y_PROMPT_DISMISSED, false).apply()
        }
        val show = prefs.getBoolean(KEY_CONSENT_GIVEN, false) && hasPairing() &&
            completed < 4 && !dismissed
        accessibilityBanner.visibility = if (show) View.VISIBLE else View.GONE
        accessibilityBannerSummary.text = when {
            // 无障碍是「能不能操作手机」的硬前提，标题栏先把它说成一句可点的话，
            // 而不是混在「已完成 1/4 项」里让用户自己去数。
            !a11yOn -> getString(R.string.accessibility_banner_cta_a11y)
            completed >= 4 -> getString(R.string.accessibility_banner_summary_done)
            else -> getString(R.string.accessibility_banner_summary_progress, completed)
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

        if (setupRows.size != 4) return
        bindRow(
            setupRows[0],
            if (a11yOn) R.string.setup_status_on else R.string.setup_status_off,
            if (a11yOn) R.color.success else R.color.warning,
            R.string.setup_action_settings
        ) { openAccessibilitySettings() }
        bindRow(
            setupRows[1],
            if (batteryOk) R.string.setup_status_unrestricted else R.string.setup_status_restricted,
            if (batteryOk) R.color.success else R.color.warning,
            R.string.setup_action_settings
        ) { openBatterySettings() }
        bindRow(
            setupRows[2],
            if (autostartDone) R.string.setup_status_confirmed else R.string.setup_status_confirm,
            if (autostartDone) R.color.success else R.color.warning,
            R.string.setup_action_settings
        ) { openAutoStartSettings() }
        bindRow(
            setupRows[3],
            if (lockDone) R.string.setup_status_confirmed else R.string.setup_status_confirm,
            if (lockDone) R.color.success else R.color.warning,
            R.string.setup_action_steps
        ) { openBackgroundLockGuide() }

        bindManualCheck(setupRows[2].done, KEY_AUTOSTART_CONFIRMED, autostartDone, R.string.setup_item_done)
        bindManualCheck(setupRows[3].done, KEY_BG_LOCK_CONFIRMED, lockDone, R.string.setup_item_done)
    }

    private fun bindRow(
        binding: SetupRowBinding,
        statusRes: Int,
        colorRes: Int,
        actionRes: Int,
        action: () -> Unit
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
        textRes: Int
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
                    Uri.parse("package:$packageName")
                )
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
        val candidates = listOf(
            ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.oplus.safecenter", "com.oplus.safecenter.permission.startup.StartupAppListActivity"),
            ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"),
            ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity")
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
                    Uri.parse("package:$packageName")
                )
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
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    /** 未配对弹窗：主页面之上提示，唯一入口是扫码一键配对。 */
    private fun showPairingPrompt() {
        if (hasPairing()) return
        MaterialAlertDialogBuilder(this)
            .setTitle(R.string.pairing_modal_title)
            .setMessage(R.string.pairing_modal_message)
            .setPositiveButton(R.string.pairing_modal_scan_qr) { _, _ -> onScanClicked() }
            .setNeutralButton(R.string.pairing_modal_cancel, null)
            .setCancelable(true)
            .show()
    }

    private fun hasPairing(): Boolean =
        !authStoreSafeBase().isNullOrEmpty() && !authStore.deviceToken.isNullOrEmpty()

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
                        .putExtra(Intent.EXTRA_COMPONENT_NAME, component.flattenToString())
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

    private fun isAccessibilityServiceEnabled(): Boolean {
        val component = ComponentName(this, AccessibilityServiceImpl::class.java)
        val enabled = Settings.Secure.getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
            .orEmpty()
        val full = component.flattenToString()
        val short = component.flattenToShortString()
        val fromSettings = enabled.split(":").any {
            it.equals(full, ignoreCase = true) || it.equals(short, ignoreCase = true)
        }
        if (fromSettings) return true
        // 某些 ROM 的 Secure 字符串会延迟写入；以系统已绑定服务列表为准，避免误报“未开启”。
        val am = getSystemService(ACCESSIBILITY_SERVICE) as? AccessibilityManager ?: return false
        return am.getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK).any { info ->
            val si = info.resolveInfo?.serviceInfo ?: return@any false
            si.packageName == packageName && si.name == AccessibilityServiceImpl::class.java.name
        }
    }

    // ---------- 扫码 / 深链一键配对 ----------

    /** Android 13+ 弹通知需运行时授权；低版本 manifest 声明即够。拒绝不影响其它功能。 */
    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED
        ) return
        try {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQ_POST_NOTIFICATIONS)
        } catch (_: Exception) {
            // 权限弹窗被系统限制时静默跳过，show_notification 会以 Fail 返回给上层。
        }
    }

    private fun onScanClicked() {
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

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_CAMERA && grantResults.isNotEmpty() &&
            grantResults[0] == PackageManager.PERMISSION_GRANTED
        ) {
            launchScanner()
        } else if (requestCode == REQ_CAMERA) {
            Toast.makeText(this, getString(R.string.pairing_scan_no_camera), Toast.LENGTH_SHORT).show()
        }
        // REQ_POST_NOTIFICATIONS：允许/拒绝都不打断主流程；拒绝时 show_notification 会明确报错。
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_FILE_CHOOSER) {
            handleFileChooserResult(resultCode, data)
            return
        }
        val result = IntentIntegrator.parseActivityResult(requestCode, resultCode, data)
        if (result != null) {
            val contents = result.contents
            if (contents.isNullOrEmpty()) return
            if (!applyPairingLink(contents)) {
                Toast.makeText(this, getString(R.string.pairing_scan_invalid), Toast.LENGTH_LONG).show()
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    /** 处理通知点击与 dshmobile://pair/?base=...&code=... 深链（冷启动 onNewIntent 与扫码共用）。 */
    private fun handleIncomingIntent(intent: Intent) {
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
        performPairing()
    }

    /** 扫码配对：POST /pair（一次性 code），从 303 的 Set-Cookie 提取 dmb 令牌。 */
    private fun performPairing() {
        if (pairingInFlight) return
        val base = scannedBase?.let { normalizeBase(it) }
        val code = scannedCode?.trim().orEmpty()
        if (base == null) {
            Toast.makeText(this, getString(R.string.pairing_invalid_url), Toast.LENGTH_SHORT).show()
            return
        }
        if (!code.matches(Regex("^\\d{6}$"))) {
            Toast.makeText(this, getString(R.string.pairing_code_expired), Toast.LENGTH_SHORT).show()
            return
        }
        val name = "android-phone"
        pairingInFlight = true
        scope.launch(Dispatchers.IO) {
            var result: PairResult = PairResult.Failure(getString(R.string.pairing_failed))
            try {
                val url = base + "/plugins/dsh-mobile-bridge/pair"
                val form = FormBody.Builder().add("name", name).add("code", code).build()
                // 关键：/pair 成功返回 303，OkHttp 默认会跟随重定向而丢失 Set-Cookie
                val client = OkHttpClient.Builder()
                    .followRedirects(false)
                    .followSslRedirects(false)
                    .build()
                val request = Request.Builder()
                    .url(url)
                    .header("User-Agent", "dsh-mobile-bridge-android")
                    .post(form)
                    .build()
                client.newCall(request).execute().use { response ->
                    result = when (response.code) {
                        303 -> {
                            val token = response.headers("set-cookie")
                                .firstNotNullOfOrNull { cookie ->
                                    Regex("""(?:^|;\s*)$DEVICE_COOKIE=([^;]+)""")
                                        .find(cookie)?.groupValues?.get(1)?.takeIf { it.isNotEmpty() }
                                }
                            if (token != null) PairResult.Success(token) else PairResult.Failure(getString(R.string.pairing_failed))
                        }
                        403, 404, 410 -> PairResult.Failure(getString(R.string.pairing_code_expired))
                        429 -> PairResult.Failure(getString(R.string.pairing_failed) + "（设备数已满或尝试过多）")
                        else -> PairResult.Failure(getString(R.string.pairing_failed) + "（HTTP ${response.code}）")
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
                    localUnbound = false
                    withContext(Dispatchers.Main) {
                        pairingInFlight = false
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
                        Toast.makeText(this@MainActivity, msg, Toast.LENGTH_LONG).show()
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

    private sealed class PairResult {
        data class Success(val token: String) : PairResult()
        data class Failure(val message: String) : PairResult()
    }

    private fun initializeConnection() {
        if (!hasPairing()) {
            webView.loadDataWithBaseURL(
                null,
                "<html><body style=\"font-family:sans-serif;padding:24px;text-align:center\"><h2>DSH Mobile Bridge</h2><p>请扫描电脑上的一键配对二维码完成连接。</p></body></html>",
                "text/html",
                "UTF-8",
                null
            )
            return
        }
        connectNow()
    }

    /**
     * 切换连接通道（手动 / 自动容灾共用）：更新生效 base → 断开旧 WS → 重建连接。
     * base 必须在缓存的通道白名单内（防 PC/深链把手机指到任意地址）。
     */
    private fun switchToChannel(rawBase: String, label: String = ""): Boolean {
        val channels = ChannelStore.parse(authStore.channelsJson)
        val base = ChannelStore.normalize(rawBase) ?: return false
        // 白名单为空时（首次尚未拉取到列表）允许当前 base 与深链 base 的规范化地址，
        // 但不允许任意第三方地址；有列表时严格按列表校验。
        val allowed = if (channels.isEmpty()) {
            base == ChannelStore.normalize(authStore.publicBase)
        } else {
            ChannelStore.isAllowed(channels, base)
        }
        if (!allowed) {
            Toast.makeText(this, R.string.channel_switch_rejected, Toast.LENGTH_SHORT).show()
            return false
        }
        authStore.publicBase = base
        authStore.lastFailoverBase = null
        renderChannelChip()
        Toast.makeText(this, getString(R.string.channel_switch_ok, label.ifEmpty { base }), Toast.LENGTH_SHORT).show()
        connectNow()
        // 换通道后 Web UI 的 origin/cookie 也换了：必须强制重载，不能被「同 base 只 load 一次」拦掉。
        loadWebUi(force = true)
        return true
    }

    /** 连续失败后的自动容灾：轮换到下一个候选通道；成功切换返回 true 让旧连接停止重连。 */
    private fun failoverToNextChannel(): Boolean {
        val channels = ChannelStore.parse(authStore.channelsJson)
        if (channels.size < 2) return false
        val next = ChannelStore.nextFailover(channels, authStore.publicBase, authStore.lastFailoverBase) ?: return false
        val base = ChannelStore.normalize(next.base) ?: return false
        authStore.publicBase = base
        authStore.lastFailoverBase = ChannelStore.normalize(next.base)
        renderChannelChip()
        Log.i("MainActivity", "auto-failover -> ${next.label} ($base)")
        connectNow()
        return true
    }

    /** 连接成功后拉取候选通道列表并持久化，供手动切换/容灾使用。 */
    private fun refreshChannels() {
        val base = authStoreSafeBase() ?: return
        val token = authStore.deviceToken ?: return
        scope.launch(Dispatchers.IO) {
            try {
                val url = base.trimEnd('/') + "/plugins/dsh-mobile-bridge/channels.json"
                val req = Request.Builder()
                    .url(url)
                    .header("Cookie", "$DEVICE_COOKIE=$token")
                    .header("User-Agent", "dsh-mobile-bridge-android")
                    .get()
                    .build()
                OkHttpClient().newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) return@use
                    val body = resp.body?.string().orEmpty()
                    val arr = org.json.JSONObject(body).optJSONArray("channels") ?: return@use
                    val parsed = ChannelStore.parse(arr.toString())
                    if (parsed.isNotEmpty()) {
                        authStore.channelsJson = ChannelStore.serialize(parsed)
                    }
                    // 拉取成功后顶栏必须同步：切换/容灾可能已经改了 publicBase。
                    runOnUiThread { renderChannelChip() }
                }
            } catch (_: Exception) {
                // best-effort：拉取失败不影响控制通道。
            }
        }
    }

    private data class RefreshRepairResult(
        val switched: Boolean,
        val ok: Boolean,
        val detail: String,
    )

    /**
     * 顶栏刷新时调用 PC 自愈端点：修隧道 → 拿最新通道列表 → 必要时切回局域网。
     * 失败不抛异常、不打断原有「重连 + 重载」四步。
     */
    private suspend fun repairConnectionOnRefresh(): RefreshRepairResult = withContext(Dispatchers.IO) {
        val base = authStoreSafeBase() ?: return@withContext RefreshRepairResult(false, false, "")
        val token = authStore.deviceToken ?: return@withContext RefreshRepairResult(false, false, "")
        val url = base.trimEnd('/') + "/plugins/dsh-mobile-bridge/repair"
        try {
            val client = OkHttpClient.Builder()
                .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
                .callTimeout(35, java.util.concurrent.TimeUnit.SECONDS)
                .build()
            val request = Request.Builder()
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
                val detail = when {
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

    private fun connectNow() {
        // Web 端已解绑：本机不再用已撤销 token 建连；重新扫码配对会清掉这个 flag。
        if (localUnbound) return
        // 避免重复建连
        wsManager?.disconnect()
        val base = authStoreSafeBase() ?: return
        val token = authStore.deviceToken ?: return
        val wsUrl = base.trimEnd('/') + "/plugins/dsh-mobile-bridge/control"
        executor = AccessibilityInstructionExecutor(AccessibilityServiceImpl.serviceRef)
        wsManager = WebSocketManager(
            wsUrl = wsUrl,
            deviceToken = token,
            executor = executor!!,
            pending = pending,
            onStatusChange = { status ->
                updateStatus(status)
                if (status == WebSocketManager.ConnectionStatus.CONNECTED) refreshChannels()
            },
            onSwitchChannel = { base, label -> runOnUiThread { switchToChannel(base, label) } },
      // PC 直连通知：会话完成 / 需要澄清 / 工具审批 → 系统通知（点开回到 App 里的 Web UI 处理）。
      onNotify = { frame ->
        runOnUiThread {
          try {
            PhoneNotify.show(
              this,
              kind = frame.kind,
              title = frame.title,
              body = frame.body,
              notificationId = frame.notificationId,
              ongoing = frame.ongoing,
              sessionId = frame.sessionId,
            )
          } catch (e: Exception) {
            android.util.Log.w("MainActivity", "phone notify show failed: ${e.message}")
          }
        }
      },
            onFailover = { failoverToNextChannel() },
            onUnauthorized = { handleUnauthorized() },
            profileProvider = {
                runCatching {
                    val p = com.dsh.mobilebridge.capabilities.ProfilePersistence.load(this)
                        ?: com.dsh.mobilebridge.capabilities.CapabilityProbe(this).toProfile().also {
                            com.dsh.mobilebridge.capabilities.ProfilePersistence.save(this, it)
                        }
                    p.toJson().toString()
                }.getOrNull()
            }
        )
        AccessibilityServiceImpl.eventSender = { event -> wsManager?.sendEvent(event) }
        // P2-6：前台服务保活，WS 不再随 Activity onStop 断开。
        try {
            ContextCompat.startForegroundService(this, Intent(this, ConnectionService::class.java))
        } catch (_: Exception) {
            // 部分定制 ROM 拒绝后台启动前台服务；Activity 内连接仍可工作。
        }
        wsManager?.connect()
        // 网络切换（Wi-Fi ↔ 4G/5G）立即重连：默认网络就绪时强制 WS 重建，
        // 避免等 20s×2 心跳超时（约 40s）才恢复。WebView SSE 由浏览器自行重连。
        if (networkMonitor == null) {
            networkMonitor = com.dsh.mobilebridge.control.NetworkMonitor(this) { transport ->
                if (!localUnbound && transport != "lost") {
                    wsManager?.forceReconnect("network-$transport")
                }
            }
            networkMonitor?.start()
        }
        // 关键：审批卡走 Web UI 的 SSE(/events, withCredentials)，需要 dmb 设备 cookie。
        // 配对是 OkHttp 完成的，其 cookie 不会自动进 WebView；必须显式同步，否则
        // Web UI 停在"绑定手机"页、SSE 401、宿主判定无在线设备 → 审批 fail-closed。
        // 注意：此处可能被每轮 WS 重连再次调用；是否真的 loadUrl 由 WebUiLoadPolicy 决定。
        loadWebUi()
    }

    /**
     * 同步设备 cookie 后 load Web UI。
     *
     * 复盘：原先每次 WS 重连的 CONNECTING 回调都会走 loadWebUi → loadUrl，冷启动被放大到 ~18s，
     * 重连越多白屏越久。现在交给 [WebUiLoadPolicy]：同一 base 只 load 一次（重连/回前台不重载），
     * 只有换 base 或用户显式动作（重试/切换通道/换绑）才真的 loadUrl，需要合并时延迟一次。
     */
    private fun loadWebUi(force: Boolean = false) {
        val base = authStoreSafeBase() ?: return
        val token = authStore.deviceToken ?: return
        val decision = WebUiLoadPolicy.decide(
            base = base,
            lastLoadedBase = webUiLastLoadedBase,
            lastLoadAt = webUiLastLoadAt,
            now = android.os.SystemClock.elapsedRealtime(),
            force = force,
        )
        if (!decision.loadNow && decision.reloadDelayMs <= 0L) return
        webView.visibility = View.VISIBLE
        if (decision.showOverlay) showWebLoading()
        val doLoad = Runnable {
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

    private fun performWebUiLoad(base: String, token: String) {
        val cookie = buildString {
            append("$DEVICE_COOKIE=$token; Path=/; HttpOnly; SameSite=Lax")
            if (base.startsWith("https://")) append("; Secure")
        }
        try {
            CookieManager.getInstance().apply {
                setCookie(base, cookie)
                flush()
            }
        } catch (_: Exception) {
            // 部分 ROM 的 CookieManager 可能拒绝；WS 控制通道仍可用。
        }
        cancelWebLoadTimers()
        webLoadFailed = false
        webUiLastLoadedBase = base
        webUiLastLoadAt = android.os.SystemClock.elapsedRealtime()
        webView.visibility = View.VISIBLE
        webView.stopLoading()
        webView.loadUrl(base)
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
    private fun topBarStatusOf(status: WebSocketManager.ConnectionStatus): Pair<Int, Int> = when {
        status == WebSocketManager.ConnectionStatus.CONNECTED && isAccessibilityServiceEnabled() ->
            R.string.status_operable to R.color.success
        status == WebSocketManager.ConnectionStatus.CONNECTED ->
            R.string.status_connected_no_a11y to R.color.warning
        status == WebSocketManager.ConnectionStatus.DISCONNECTED ->
            R.string.status_disconnected to R.color.error
        status == WebSocketManager.ConnectionStatus.CONNECTING ->
            R.string.status_connecting to R.color.warning
        else -> R.string.status_reconnecting to R.color.warning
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
        channelChip.text = ChannelLabel.forCurrent(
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
        topBarRefreshAnimation = RotateAnimation(
            0f, 360f,
            Animation.RELATIVE_TO_SELF, 0.5f,
            Animation.RELATIVE_TO_SELF, 0.5f,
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
                // 自愈若未切通道，仍按原逻辑拉一次最新通道列表。
                if (!repaired.switched) refreshChannels()
                wsManager?.forceReconnect("user-refresh")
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
            val text = if (note.isNullOrEmpty()) getString(R.string.topbar_refresh_done) else "$note · ${getString(R.string.topbar_refresh_done)}"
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
            renderTopBarStatus(status)
        }
    }

    override fun onStart() {
        super.onStart()
        if (!localUnbound && prefs.getBoolean(KEY_CONSENT_GIVEN, false) && hasPairing() && wsManager == null) {
            connectNow()
        }
    }

    // P2-6：不在 onStop 断开——连接由前台服务持有，退到后台仍保持 WSS。
    override fun onDestroy() {
        // 页面销毁时若有未消费的文件选择请求，必须给一次 null，避免调用方永久挂起。
        filePathCallback?.onReceiveValue(null)
        filePathCallback = null
        AccessibilityServiceImpl.eventSender = null
        networkMonitor?.stop()
        networkMonitor = null
        wsManager?.disconnect()
        scope.cancel()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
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
    }
}
