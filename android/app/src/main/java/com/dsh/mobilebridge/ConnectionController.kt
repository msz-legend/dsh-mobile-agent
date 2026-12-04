// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.dsh.mobilebridge.capabilities.CapabilityProbe
import com.dsh.mobilebridge.capabilities.ProfilePersistence
import com.dsh.mobilebridge.control.Channel
import com.dsh.mobilebridge.control.ChannelLabel
import com.dsh.mobilebridge.control.ChannelStore
import com.dsh.mobilebridge.control.NetworkMonitor
import com.dsh.mobilebridge.control.PendingInstructionStore
import com.dsh.mobilebridge.control.RouteSelector
import com.dsh.mobilebridge.control.WebSocketManager
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.TimeUnit
import kotlin.math.min

/**
 * 控制连接的进程级持有者。
 *
 * WebSocket/NetworkMonitor 不再归 Activity 所有：Activity 只是观察者。退到后台或
 * Activity 被系统回收时，前台服务 + 本单例继续维持连接；网络变化时由这里统一选路。
 */
object ConnectionController {
    @Volatile
    var wsManager: WebSocketManager? = null
        private set

    /** 重连进度快照（加载遮罩用）：Pair(尝试序号 0 起，下次重连延迟 ms 或 null)。 */
    fun reconnectSnapshot(): Pair<Int, Long?>? =
        wsManager?.let { manager -> manager.reconnectAttemptCount to manager.nextReconnectDelayMs() }

    @Volatile
    var lastStatus: WebSocketManager.ConnectionStatus = WebSocketManager.ConnectionStatus.DISCONNECTED
        private set

    @Volatile
    var primaryUnhealthyUntilMs: Long = 0L
        private set

    private var appContext: Context? = null
    private var activityRef: WeakReference<MainActivity>? = null
    private var authStore: DeviceAuthStore? = null
    private var networkMonitor: NetworkMonitor? = null
    private val pending = PendingInstructionStore()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val routeLock = Any()

    @Volatile private var foreground = false

    @Volatile private var locallyUnbound = false

    @Volatile var currentTransport: String = "unknown"
        private set

    @Volatile private var activeBase: String? = null

    @Volatile private var lastRouteSwitchAtMs = 0L

    @Volatile private var pendingUiReload = false
    private var recoveryJob: Job? = null
    private var routeJob: Job? = null

    /** Activity 回到前台时绑定观察者；若进程内连接仍在，不重建 WS。 */
    fun bind(activity: MainActivity) {
        appContext = activity.applicationContext
        activityRef = WeakReference(activity)
        foreground = true
        ensureStore()
        ensureNetworkMonitor()
        if (locallyUnbound) return

        if (wsManager == null && isPairedAndConsented()) {
            connectInternal(forceUiReload = pendingUiReload)
        } else {
            // 后台期间若切过通道，回前台只补一次整页重载；否则不刷新页面。
            val missedReload = pendingUiReload
            pendingUiReload = false
            withActivity { it.applyConnectionStatus(lastStatus) }
            withActivity { it.applyWebUiBaseChanged(missedReload) }
        }
    }

    /** Activity 离开前台：只摘掉 UI 观察者，不碰 WS/NetworkMonitor。 */
    fun unbind(activity: MainActivity) {
        if (activityRef?.get() === activity) activityRef = null
        foreground = false
    }

    /** 前台服务启动时确保有一条连接；没有 UI 也能跑。 */
    fun ensureFromService(context: Context) {
        if (appContext == null) appContext = context.applicationContext
        ensureStore()
        if (locallyUnbound) return
        ensureNetworkMonitor()
        if (wsManager == null && isPairedAndConsented()) connectInternal(forceUiReload = false)
    }

    /** 配对成功/用户主动连接。 */
    fun connect(
        activity: MainActivity? = null,
        forceUiReload: Boolean = false,
    ) {
        if (activity != null) {
            appContext = activity.applicationContext
            activityRef = WeakReference(activity)
            foreground = true
        }
        ensureStore()
        connectInternal(forceUiReload = forceUiReload)
    }

    fun forceReconnect(reason: String) {
        if (locallyUnbound) return
        wsManager?.forceReconnect(reason)
    }

    /** 手动软恢复入口：立即拉一次通道列表（成功后内部会评估选路）。 */
    fun refreshChannelsNow() {
        if (locallyUnbound) return
        scope.launch { fetchChannels() }
    }

    fun setLocalUnbound(unbound: Boolean) {
        locallyUnbound = unbound
        if (unbound) {
            stopConnection()
            pendingUiReload = false
        }
    }

    fun isLocalUnbound(): Boolean = locallyUnbound

    /** Web 端解绑：停连接但保留凭证语义由调用方处理。 */
    fun stopForUnbind() {
        stopConnection()
    }

    /** 401：凭证失效，清掉本地凭证并回到未配对态。 */
    fun revokeCredentials() {
        stopConnection()
        try {
            authStore?.apply {
                deviceToken = null
                publicBase = null
                channelsJson = null
                lastFailoverBase = null
            }
        } catch (e: Exception) {
            Log.w(TAG, "revokeCredentials failed: ${e.message}")
        }
        locallyUnbound = false
    }

    /** 手动/PC 下发/选路共用的切通道入口。 */
    fun switchToChannel(
        rawBase: String,
        label: String = "",
    ): Boolean {
        val store = authStore ?: return false
        val channels = ChannelStore.parse(store.channelsJson)
        val base = ChannelStore.normalize(rawBase) ?: return false
        val current = ChannelStore.normalize(store.publicBase)
        val allowed =
            if (channels.isEmpty()) {
                base == current
            } else {
                ChannelStore.isAllowed(channels, base)
            }
        if (!allowed) {
            withActivity { it.applyChannelSwitchRejected() }
            return false
        }
        if (current == base && wsManager != null) return true

        val primary = channels.firstOrNull { it.kind.equals("primary", ignoreCase = true) }
        if (primary != null && ChannelStore.normalize(primary.base) == base) {
            primaryUnhealthyUntilMs = 0L
        }
        store.publicBase = base
        store.lastFailoverBase = null
        Log.i(TAG, "switch channel -> ${label.ifEmpty { ChannelLabel.shortLabel(baseKind(channels, base)) }} ($base)")
        connectInternal(forceUiReload = true)
        withActivity { it.applyChannelSwitchOk(label.ifEmpty { base }) }
        return true
    }

    /** WS 连续失败后的容灾轮换。 */
    fun failoverToNextChannel(): Boolean {
        val store = authStore ?: return false
        val channels = ChannelStore.parse(store.channelsJson)
        if (channels.size < 2) return false
        val next = ChannelStore.nextFailover(channels, store.publicBase, store.lastFailoverBase) ?: return false
        val base = ChannelStore.normalize(next.base) ?: return false
        val current = ChannelStore.normalize(store.publicBase)
        val primary = channels.firstOrNull { it.kind.equals("primary", ignoreCase = true) }
        if (current != null && primary != null && current == ChannelStore.normalize(primary.base)) {
            primaryUnhealthyUntilMs = SystemClock.elapsedRealtime() + PRIMARY_FAILURE_COOLDOWN_MS
        }
        store.publicBase = base
        store.lastFailoverBase = base
        Log.i(TAG, "auto-failover -> ${next.label} ($base)")
        connectInternal(forceUiReload = true)
        return true
    }

    private fun connectInternal(forceUiReload: Boolean) {
        StartupInstrument.mark("connection.connectInternal.start")
        if (locallyUnbound) return
        val ctx = appContext ?: return
        val store = authStore ?: return
        val base = ChannelStore.normalize(store.publicBase) ?: return
        val token = store.deviceToken?.takeIf { it.isNotBlank() } ?: return
        if (base == activeBase && wsManager != null) {
            if (forceUiReload) requestUiReload()
            return
        }

        wsManager?.disconnect()
        activeBase = base
        val manager =
            WebSocketManager(
                wsUrl = base.trimEnd('/') + "/plugins/dsh-mobile-bridge/control",
                deviceToken = token,
                executor = AccessibilityInstructionExecutor(AccessibilityServiceImpl.serviceRef),
                pending = pending,
                onStatusChange = { status -> onConnectionStatus(status, base) },
                onSwitchChannel = { switchedBase, label -> switchToChannel(switchedBase, label) },
                onFailover = { failoverToNextChannel() },
                onUnauthorized = {
                    revokeCredentials()
                    withActivity { it.applyUnauthorizedUi() }
                },
                onNotify = { frame -> deliverNotify(frame) },
                onChannelsChanged = { onChannelsChangedFrame() },
                profileProvider = { profileJson(ctx) },
            )
        wsManager = manager

        AccessibilityServiceImpl.eventSender = { event -> manager.sendEvent(event) }
        NotificationEventService.eventSender.set { event -> manager.sendEvent(event) }

        try {
            ContextCompat.startForegroundService(ctx, android.content.Intent(ctx, ConnectionService::class.java))
        } catch (e: Exception) {
            Log.w(TAG, "start foreground service failed: ${e.message}")
        }
        ensureNetworkMonitor()
        manager.connect()
        StartupInstrument.mark("connection.websocket.connect.called")
        if (forceUiReload) requestUiReload() else withActivity { it.applyWebUiBaseChanged(false) }
        StartupInstrument.mark("connection.connectInternal.end")
    }

    private fun onConnectionStatus(
        status: WebSocketManager.ConnectionStatus,
        base: String,
    ) {
        lastStatus = status
        withActivity { it.applyConnectionStatus(status) }
        if (status != WebSocketManager.ConnectionStatus.CONNECTED) return

        val store = authStore ?: return
        val channels = ChannelStore.parse(store.channelsJson)
        val primary = channels.firstOrNull { it.kind.equals("primary", ignoreCase = true) }
        val primaryBase = primary?.base?.let { ChannelStore.normalize(it) }
        if (primaryBase != null && primaryBase == base) {
            primaryUnhealthyUntilMs = 0L
            recoveryJob?.cancel()
            recoveryJob = null
        } else if (primaryBase != null) {
            startPrimaryRecovery(primaryBase)
        }
        scope.launch { fetchChannels() }
    }

    /**
     * PC 广播 channels_changed：通道列表可能已过期（PC 换网/换 LAN IP/隧道地址变化）。
     * 限流 3s 防止 PC 连续广播引发重拉风暴；重拉成功后 fetchChannels 内部会重选路。
     */
    private var lastChannelsChangedAt = 0L

    private fun onChannelsChangedFrame() {
        val now = System.currentTimeMillis()
        if (now - lastChannelsChangedAt < CHANNELS_CHANGED_THROTTLE_MS) {
            Log.i(TAG, "channels_changed throttled")
            return
        }
        lastChannelsChangedAt = now
        scope.launch { fetchChannels() }
    }

    private suspend fun fetchChannels() {
        val store = authStore ?: return
        val base = ChannelStore.normalize(store.publicBase) ?: return
        val token = store.deviceToken ?: return
        try {
            val client =
                OkHttpClient
                    .Builder()
                    .connectTimeout(8, TimeUnit.SECONDS)
                    .readTimeout(8, TimeUnit.SECONDS)
                    .callTimeout(10, TimeUnit.SECONDS)
                    .build()
            val request =
                Request
                    .Builder()
                    .url(base.trimEnd('/') + "/plugins/dsh-mobile-bridge/channels.json")
                    .header("Cookie", "dmb=$token")
                    .header("User-Agent", "dsh-mobile-bridge-android")
                    .get()
                    .build()
            client.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return@use
                val body = response.body?.string().orEmpty()
                val parsed = ChannelStore.parse(JSONObject(body).optJSONArray("channels")?.toString())
                if (parsed.isNotEmpty()) store.channelsJson = ChannelStore.serialize(parsed)
                withActivity { it.applyChannelsUpdated() }
            }
            evaluateRoute("channels-updated")
        } catch (e: Exception) {
            Log.w(TAG, "fetch channels failed: ${e.message}")
        }
    }

    private fun ensureStore() {
        if (authStore != null) return
        val ctx = appContext ?: return
        authStore =
            try {
                DeviceAuthStore(ctx)
            } catch (e: Exception) {
                Log.w(TAG, "DeviceAuthStore init failed: ${e.message}")
                null
            }
    }

    private fun ensureNetworkMonitor() {
        val ctx = appContext ?: return
        val monitor =
            networkMonitor ?: NetworkMonitor(ctx) { transport -> onNetworkChanged(transport) }.also {
                networkMonitor = it
            }
        currentTransport = monitor.currentTransport()
        // start() 幂等（isRegistered 去重）；注册失败（如缺权限/服务未就绪）后每次重连都会重试。
        monitor.start()
    }

    private fun onNetworkChanged(transport: String) {
        currentTransport = transport
        routeJob?.cancel()
        routeJob =
            scope.launch {
                if (locallyUnbound || !isPairedAndConsented()) return@launch
                if (transport == "lost") {
                    wsManager?.forceReconnect("network-lost")
                    return@launch
                }
                val switched = evaluateRoute("network-$transport")
                if (!switched) wsManager?.forceReconnect("network-$transport")
            }
    }

    /** 网络变化后的选路；返回 true 表示已切通道，不需要再 forceReconnect。 */
    private suspend fun evaluateRoute(reason: String): Boolean {
        val store = authStore ?: return false
        val channels = ChannelStore.parse(store.channelsJson)
        if (channels.isEmpty()) return false
        // 先重读实时 transport：断网期间 NetworkMonitor 可能没机会回调，缓存的
        // 过期值会让 isLocalNetwork() 判断错，导致 WiFi 恢复后永远回不到 LAN。
        currentTransport = networkMonitor?.currentTransport()?.takeIf { it != "lost" } ?: currentTransport
        val current = ChannelStore.normalize(store.publicBase)
        val lanBase = channels.firstOrNull { it.kind.equals("lan", ignoreCase = true) }?.base
        val lanReachable =
            if (RouteSelector.isLocalNetwork(currentTransport) && lanBase != null) {
                probeReachable(lanBase, LAN_PROBE_TIMEOUT_MS)
            } else {
                false
            }
        val decision =
            RouteSelector.best(
                channels = channels,
                currentBase = current,
                transport = currentTransport,
                lanReachable = lanReachable,
                primaryHealthy = SystemClock.elapsedRealtime() >= primaryUnhealthyUntilMs,
            )
        val target = decision.channel ?: return false
        val now = SystemClock.elapsedRealtime()
        synchronized(routeLock) {
            if (now - lastRouteSwitchAtMs < ROUTE_SWITCH_MIN_INTERVAL_MS) return false
            lastRouteSwitchAtMs = now
        }
        Log.i(TAG, "$reason: ${decision.reason}")
        return switchToChannel(target.base, decision.reason)
    }

    private suspend fun probeReachable(
        rawBase: String,
        timeoutMs: Long,
    ): Boolean =
        withContext(Dispatchers.IO) {
            val base = ChannelStore.normalize(rawBase) ?: return@withContext false
            val client =
                OkHttpClient
                    .Builder()
                    .connectTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
                    .build()
            val request =
                Request
                    .Builder()
                    .url(base)
                    .get()
                    .build()
            try {
                client.newCall(request).execute().use { response ->
                    response.code == 200 || response.code == 401
                }
            } catch (e: Exception) {
                Log.d(TAG, "probe $base failed: ${e.message}")
                false
            }
        }

    private fun startPrimaryRecovery(primaryBase: String) {
        recoveryJob?.cancel()
        recoveryJob =
            scope.launch {
                var intervalMs = PRIMARY_RECOVERY_INTERVAL_MS
                var streak = 0
                while (isActive && !locallyUnbound && isPairedAndConsented()) {
                    delay(intervalMs)
                    if (probeReachable(primaryBase, PRIMARY_PROBE_TIMEOUT_MS)) {
                        streak += 1
                        if (streak >= PRIMARY_RECOVERY_SUCCESS_STREAK) {
                            Log.i(TAG, "primary recovered after $streak probes: $primaryBase")
                            primaryUnhealthyUntilMs = 0L
                            switchToChannel(primaryBase, "公网通道恢复")
                            break
                        }
                    } else {
                        streak = 0
                        intervalMs = min(intervalMs * 2, PRIMARY_RECOVERY_MAX_INTERVAL_MS)
                    }
                }
            }
    }

    private fun requestUiReload() {
        if (foreground) {
            withActivity { it.applyWebUiBaseChanged(true) }
        } else {
            pendingUiReload = true
        }
    }

    private fun withActivity(block: (MainActivity) -> Unit) {
        val activity = activityRef?.get() ?: return
        if (activity.isFinishing || activity.isDestroyed) return
        activity.runOnUiThread {
            if (!activity.isFinishing && !activity.isDestroyed) block(activity)
        }
    }

    private fun deliverNotify(frame: WebSocketManager.NotifyFrame) {
        val ctx = appContext ?: return
        try {
            PhoneNotify.show(
                ctx,
                kind = frame.kind,
                title = frame.title,
                body = frame.body,
                notificationId = frame.notificationId,
                ongoing = frame.ongoing,
                sessionId = frame.sessionId,
            )
        } catch (e: Exception) {
            Log.w(TAG, "phone notify show failed: ${e.message}")
        }
    }

    private fun profileJson(context: Context): String? =
        runCatching {
            val profile =
                ProfilePersistence.load(context)
                    ?: CapabilityProbe(context).toProfile().also { ProfilePersistence.save(context, it) }
            profile.toJson().toString()
        }.getOrNull()

    private fun isPairedAndConsented(): Boolean {
        val store = authStore ?: return false
        val ctx = appContext ?: return false
        if (store.deviceToken.isNullOrBlank() || store.publicBase.isNullOrBlank()) return false
        return consentPrefs(ctx).getBoolean(KEY_CONSENT_GIVEN, false)
    }

    private fun consentPrefs(context: Context): SharedPreferences = SecurePrefsProvider.appPrefs(context)

    private fun stopConnection() {
        wsManager?.disconnect()
        wsManager = null
        activeBase = null
        recoveryJob?.cancel()
        recoveryJob = null
        routeJob?.cancel()
        routeJob = null
        networkMonitor?.stop()
        networkMonitor = null
        AccessibilityServiceImpl.eventSender = null
        NotificationEventService.eventSender.set(null)
        lastStatus = WebSocketManager.ConnectionStatus.DISCONNECTED
    }

    private fun baseKind(
        channels: List<Channel>,
        base: String,
    ): String = channels.firstOrNull { ChannelStore.normalize(it.base) == base }?.kind ?: "unknown"

    private const val TAG = "ConnectionController"
    private const val KEY_CONSENT_GIVEN = SecurePrefsProvider.KEY_CONSENT_GIVEN
    private const val PRIMARY_FAILURE_COOLDOWN_MS = 120_000L
    private const val LAN_PROBE_TIMEOUT_MS = 800L
    private const val PRIMARY_PROBE_TIMEOUT_MS = 2_000L
    private const val PRIMARY_RECOVERY_INTERVAL_MS = 60_000L
    private const val PRIMARY_RECOVERY_MAX_INTERVAL_MS = 300_000L
    private const val PRIMARY_RECOVERY_SUCCESS_STREAK = 2
    private const val ROUTE_SWITCH_MIN_INTERVAL_MS = 2_000L
    private const val CHANNELS_CHANGED_THROTTLE_MS = 3_000L
}
