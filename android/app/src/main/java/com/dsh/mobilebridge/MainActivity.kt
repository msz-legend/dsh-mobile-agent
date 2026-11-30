// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import com.dsh.mobilebridge.control.WebSocketManager
import com.dsh.mobilebridge.control.ChannelStore
import com.dsh.mobilebridge.control.Channel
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
    private lateinit var accessibilityBanner: View
    private lateinit var emptyState: View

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

    companion object {
        private const val PREFS_NAME = "dsh_mobile_bridge_prefs"
        private const val KEY_CONSENT_GIVEN = "consent_given"
        private const val DEVICE_COOKIE = "dmb"
        private const val REQ_CAMERA = 2001
        private const val REQ_POST_NOTIFICATIONS = 2002
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        initViews()
        initPreferences()
        requestNotificationPermissionIfNeeded()
        setupWebView()
        checkFirstLaunch()
        // 深链冷启动：dshmobile://pair/?base=...&code=...
        intent?.let { handleIncomingIntent(it) }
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
        accessibilityBanner = findViewById(R.id.accessibilityBanner)
        emptyState = findViewById(R.id.emptyState)

        val consentCheckbox = findViewById<CheckBox>(R.id.consentCheckbox)
        val consentContinueButton = findViewById<MaterialButton>(R.id.consentContinueButton)
        val accessibilityBannerOpen = findViewById<MaterialButton>(R.id.accessibilityBannerOpen)
        val accessibilityBannerClose = findViewById<MaterialButton>(R.id.accessibilityBannerClose)

        // 画像入口：打开设备能力画像页（探测学习 / 手动覆盖 / 重新学习）。
        findViewById<MaterialButton>(R.id.profileEntryButton).setOnClickListener {
            startActivity(android.content.Intent(this, ProfileActivity::class.java))
        }

        consentCheckbox.setOnCheckedChangeListener { _, isChecked ->
            consentContinueButton.isEnabled = isChecked
        }
        consentContinueButton.setOnClickListener {
            prefs.edit().putBoolean(KEY_CONSENT_GIVEN, true).apply()
            // 同意后直接进入主页面，不再强制展示无障碍/配对引导页
            enterMainFlow()
            maybeAutoPair()
        }

        // 无障碍 Banner：仅在未开启时显示，用户可点「立即开启」或「稍后」收起
        accessibilityBannerOpen.setOnClickListener { openAccessibilitySettings() }
        accessibilityBannerClose.setOnClickListener { accessibilityBanner.visibility = View.GONE }

        // 空态页扫码按钮（唯一配对入口）：persistent，替代白屏
        findViewById<MaterialButton>(R.id.emptyScanButton).setOnClickListener { onScanClicked() }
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
        }
        webView.webChromeClient = object : WebChromeClient() {}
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
            initializeConnection()
        } else {
            // P0-1：未配对时展示持久空态页（含扫码/手动按钮），再弹一次引导弹窗
            webView.visibility = View.GONE
            emptyState.visibility = View.VISIBLE
            showPairingPrompt()
        }
    }

    /** 无障碍 Banner 仅在未开启且用户未点「稍后」时显示。 */
    private fun refreshBanners() {
        val showA11y = prefs.getBoolean(KEY_CONSENT_GIVEN, false) && !isAccessibilityServiceEnabled()
        accessibilityBanner.visibility = if (showA11y && hasPairing()) View.VISIBLE else View.GONE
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
        try {
            startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
        } catch (e: Exception) {
            startActivity(Intent(Settings.ACTION_SETTINGS))
        }
    }

    private fun isAccessibilityServiceEnabled(): Boolean {
        val enabled = Settings.Secure.getString(contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES)
            ?: return false
        val component = "$packageName/${AccessibilityServiceImpl::class.java.name}"
        return enabled.split(":").any { it.equals(component, ignoreCase = true) }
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

    /** 处理 dshmobile://pair/?base=...&code=... 深链（冷启动 onNewIntent 与扫码共用）。 */
    private fun handleIncomingIntent(intent: Intent) {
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
        val uri = try { Uri.parse(raw) } catch (_: Exception) { return false }
        // 形态 1 / 3：带 base + code 的一键配对
        val isDeepScheme = "dshmobile".equals(uri.scheme, ignoreCase = true)
        val isPairHost = "pair".equals(uri.host, ignoreCase = true)
        val baseRaw = uri.getQueryParameter("base")
        val code = uri.getQueryParameter("code")?.trim().orEmpty()
        if (baseRaw != null && code.matches(Regex("^\\d{6}$")) && (isDeepScheme || isPairHost || baseRaw.startsWith("http"))) {
            val base = normalizeBase(baseRaw) ?: return false
            scannedBase = base
            scannedCode = code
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
        // 形态 2：旧版纯地址二维码（无一次性连接码）。仅保留扫码一种方式，
        // 无法自动配对，提示用电脑上「一键配对」生成的二维码。
        if (isPairHost || (uri.path?.endsWith("/pair") == true && (uri.scheme == "http" || uri.scheme == "https"))) {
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
        Toast.makeText(this, getString(R.string.channel_switch_ok, label.ifEmpty { base }), Toast.LENGTH_SHORT).show()
        connectNow()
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
                    if (parsed.isNotEmpty()) authStore.channelsJson = ChannelStore.serialize(parsed)
                }
            } catch (_: Exception) {
                // best-effort：拉取失败不影响控制通道。
            }
        }
    }

    private fun connectNow() {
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
            onFailover = { failoverToNextChannel() },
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
                if (transport != "lost") {
                    wsManager?.forceReconnect("network-$transport")
                }
            }
            networkMonitor?.start()
        }
        // 关键：审批卡走 Web UI 的 SSE(/events, withCredentials)，需要 dmb 设备 cookie。
        // 配对是 OkHttp 完成的，其 cookie 不会自动进 WebView；必须显式同步，否则
        // Web UI 停在"绑定手机"页、SSE 401、宿主判定无在线设备 → 审批 fail-closed。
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
        webView.loadUrl(base)
    }

    private fun updateStatus(status: WebSocketManager.ConnectionStatus) {
        scope.launch(Dispatchers.Main) {
            val (text, color) = when (status) {
                WebSocketManager.ConnectionStatus.CONNECTED -> R.string.status_connected to R.color.success
                WebSocketManager.ConnectionStatus.DISCONNECTED -> R.string.status_disconnected to R.color.error
                WebSocketManager.ConnectionStatus.CONNECTING -> R.string.status_connecting to R.color.warning
                WebSocketManager.ConnectionStatus.RECONNECTING -> R.string.status_reconnecting to R.color.warning
            }
            statusText.text = getString(text)
            (statusIndicator.background as? android.graphics.drawable.GradientDrawable)
                ?.setColor(ContextCompat.getColor(this@MainActivity, color))
        }
    }

    override fun onStart() {
        super.onStart()
        if (prefs.getBoolean(KEY_CONSENT_GIVEN, false) && hasPairing() && wsManager == null) {
            connectNow()
        }
    }

    // P2-6：不在 onStop 断开——连接由前台服务持有，退到后台仍保持 WSS。
    override fun onDestroy() {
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
    }
}
