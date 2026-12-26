// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.content.Context
import android.content.SharedPreferences
import android.app.NotificationManager
import android.content.ComponentName
import android.service.notification.NotificationListenerService
import android.os.SystemClock
import android.util.Log
import androidx.core.content.ContextCompat
import com.dsh.mobilebridge.capabilities.CapabilityProbe
import com.dsh.mobilebridge.capabilities.ProfilePersistence
import com.dsh.mobilebridge.control.Channel
import com.dsh.mobilebridge.control.ChannelLabel
import com.dsh.mobilebridge.control.ChannelStore
import com.dsh.mobilebridge.control.EventFrame
import com.dsh.mobilebridge.control.EventJournal
import com.dsh.mobilebridge.control.NetworkMonitor
import com.dsh.mobilebridge.control.OutboxStore
import com.dsh.mobilebridge.control.PendingInstructionStore
import com.dsh.mobilebridge.control.ReliableSender
import com.dsh.mobilebridge.control.RouteSelector
import com.dsh.mobilebridge.control.StateEventSender
import com.dsh.mobilebridge.control.SubnetMatcher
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

    /** 出站事件可靠队列：跨通道切换/重连保留，进程重启后从 SQLite 恢复。 */
    private var reliableSender: ReliableSender? = null

    private fun reliableSender(ctx: Context): ReliableSender =
        reliableSender ?: ReliableSender(OutboxStore(ctx), scope).also { reliableSender = it }

    /** 电量/网络状态事件源；跟随连接生命周期启停。 */
    private var stateEventSender: StateEventSender? = null
    private val routeLock = Any()

    @Volatile private var foreground = false

    @Volatile private var locallyUnbound = false

    @Volatile var currentTransport: String = "unknown"
        private set

    @Volatile private var activeBase: String? = null

    @Volatile private var lastRouteSwitchAtMs = 0L

    /** B-15：持续断线起点（0=已连接/未开始计时）；连上即清零。 */
    @Volatile private var disconnectedSinceMs = 0L

    /** B-15：本轮断线是否已发过可见通知（每轮最多一条，重连后重置）。 */
    @Volatile private var disconnectNoticeShown = false

    /** 本轮故障（自上次成功连接起）已尝试过的通道，容灾轮换用；连上/手动切即清空。 */
    private val failoverEpisode = java.util.Collections.synchronizedList(mutableListOf<String>())

    @Volatile private var pendingUiReload = false
    private var recoveryJob: Job? = null
    private var routeJob: Job? = null
    private var watchdogJob: Job? = null

    /** 上次主动 requestRebind 通知监听的时间（限频 60s，避免 watchdog 风暴）。 */
    @Volatile private var lastListenerRebindMs = 0L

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

    /**
     * B-12：通道刷新完成回调（兜底页软恢复第 1 步打勾用）。
     * 一次性钩子，由 Activity 设置并在消费/收尾时置空；fetchChannels 内部吞异常，
     * 所以这里拿到的是「刷新轮次结束」而非「拉取成功」——真实可达性由 WS/页面步骤兜底判定。
     */
    @Volatile
    var onChannelsRefreshed: (() -> Unit)? = null

    /** 手动软恢复入口：立即拉一次通道列表（成功后内部会评估选路）。 */
    fun refreshChannelsNow() {
        if (locallyUnbound) return
        scope.launch {
            fetchChannels()
            try {
                onChannelsRefreshed?.invoke()
            } catch (e: Exception) {
                Log.w(TAG, "onChannelsRefreshed callback failed: ${e.message}")
            }
        }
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
        resetFailoverEpisode()
        EventJournal.record("switch-channel", "-> ${label.ifEmpty { base }}")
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
        val current = ChannelStore.normalize(store.publicBase)
        // 整轮故障历史（含当前失败通道）：让 LAN 等低 rank 通道在公网全挂时也能被试到，
        // 而非在 primary↔tailscale 间无限乒乓（C 场景实测 16 次翻转、零次 LAN 尝试）。
        val history = failoverEpisode.toList() + listOfNotNull(current)
        val next = ChannelStore.nextFailover(channels, current, history) ?: run {
            // B-15：所有通道都试过了仍无候选——后台时必须让用户看见，而不是只剩 logcat。
            if (!foreground) {
                appContext?.let { ConnectionNotice.showFailoverExhausted(it) }
            }
            return false
        }
        val base = ChannelStore.normalize(next.base) ?: return false
        val primary = channels.firstOrNull { it.kind.equals("primary", ignoreCase = true) }
        if (current != null && primary != null && current == ChannelStore.normalize(primary.base)) {
            primaryUnhealthyUntilMs = SystemClock.elapsedRealtime() + PRIMARY_FAILURE_COOLDOWN_MS
        }
        if (current != null && current !in failoverEpisode) failoverEpisode.add(current)
        store.publicBase = base
        store.lastFailoverBase = base
        EventJournal.record("auto-failover", "-> ${next.label} ($base) tried=${failoverEpisode.size + 1}/${channels.size}")
        Log.i(TAG, "auto-failover -> ${next.label} ($base) episode=$failoverEpisode")
        connectInternal(forceUiReload = true)
        // B-15：容灾切换成功也要可见（前台仍走现有兜底页/重载 UI）。
        if (!foreground) {
            appContext?.let { ConnectionNotice.showFailoverSwitched(it, next.label) }
        }
        return true
    }

    /** 通道连上或手动切通道即认为本轮故障结束，清空轮换历史。 */
    private fun resetFailoverEpisode() {
        failoverEpisode.clear()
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
                // B-6：包一层状态指示执行器——执行/录制期间前台通知给用户可见反馈。
                executor = AgentStatusExecutor(
                    delegate = AccessibilityInstructionExecutor(AccessibilityServiceImpl.serviceRef),
                    contextProvider = { appContext },
                    statusProvider = { lastStatus },
                ),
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
                onPersonalAgentState = { json -> com.dsh.mobilebridge.control.PersonalAgentBus.dispatchState(json) },
                onUpdateConfig = { packages -> onUpdateConfigFrame(packages) },
                profileProvider = { profileJson(ctx) },
                reliableSender = reliableSender(ctx),
            )
        wsManager = manager
        com.dsh.mobilebridge.control.PersonalAgentBus.bind(manager::sendPersonalAgentFrame)

        AccessibilityServiceImpl.eventSender = { event -> manager.sendEvent(event) }
        NotificationEventService.eventSender.set { event -> manager.sendEvent(event) }
        val stateSender = stateEventSender ?: StateEventSender(ctx).also { stateEventSender = it }
        stateSender.start { event -> manager.sendEvent(event) }

        try {
            ContextCompat.startForegroundService(ctx, android.content.Intent(ctx, ConnectionService::class.java))
        } catch (e: Exception) {
            Log.w(TAG, "start foreground service failed: ${e.message}")
        }
        ensureNetworkMonitor()
        ensureWatchdog()
        manager.connect()
        StartupInstrument.mark("connection.websocket.connect.called")
        if (forceUiReload) requestUiReload() else withActivity { it.applyWebUiBaseChanged(false) }
        StartupInstrument.mark("connection.connectInternal.end")
    }

    /**
     * B3 看门狗：OPP/ColorOS 冻结后台网络时，WS 死而 Android 不会立刻回调 onFailure
     * （TCP 缓冲未满、心跳包可能被内核排队），App 会假在线几十分钟。
     * 看门狗每 30s 检查：若状态停留在 CONNECTING/RECONNECTING 超过 90s，或
     * CONNECTED 但最近 5 分钟无任何 WS 活动（活动由 WebSocketManager.markActivity() 打点），
     * 就强制打断重建，让连接状态尽快反映真实网络。
     */
    private fun ensureWatchdog() {
        if (watchdogJob?.isActive == true) return
        watchdogJob =
            scope.launch {
                while (isActive && !locallyUnbound) {
                    delay(WATCHDOG_INTERVAL_MS)
                    if (locallyUnbound || !isPairedAndConsented()) continue
                    maybeRebindNotificationListener()
                    val manager = wsManager ?: continue
                    val status = lastStatus
                    val now = SystemClock.elapsedRealtime()
                    val stalled =
                        when (status) {
                            WebSocketManager.ConnectionStatus.CONNECTED ->
                                // 空闲判定只在前台跑：后台进程被 ColorOS 冻结时心跳协程停摆，
                                // lastActivity 必然过期——这是冻结常态而非断线证据。后台若在解冻瞬间
                                // 判死重连，用户看到的就是「热启瞬间强制重连」。后台的真断线由
                                // 解冻后的心跳双 pong 超时/onFailure 接手，最晚 ~40s。
                                foreground && now - manager.lastActivityElapsedMs() > WATCHDOG_IDLE_STALL_MS
                            WebSocketManager.ConnectionStatus.CONNECTING,
                            WebSocketManager.ConnectionStatus.RECONNECTING,
                            -> now - manager.lastActivityElapsedMs() > WATCHDOG_PENDING_STALL_MS
                            else -> false
                        }
                    if (stalled) {
                        EventJournal.record("watchdog", "status=$status stalled, force reconnect")
                        Log.w(TAG, "watchdog: status=$status stalled, forcing reconnect")
                        manager.forceReconnect("watchdog-stall")
                    }
                    // B-15：后台持续断线超过阈值：发一条可见的中优先级通知（每轮断线只发一次）。
                    // 前台不发——用户已经能看到兜底页/顶栏的实时状态。
                    if (status != WebSocketManager.ConnectionStatus.CONNECTED && !foreground &&
                        disconnectedSinceMs > 0 &&
                        System.currentTimeMillis() - disconnectedSinceMs > DISCONNECT_NOTICE_AFTER_MS &&
                        !disconnectNoticeShown
                    ) {
                        disconnectNoticeShown = true
                        appContext?.let { ConnectionNotice.showDisconnected(it) }
                        EventJournal.record("conn-notice", "sustained disconnect > ${DISCONNECT_NOTICE_AFTER_MS / 1000}s")
                    }
                }
            }
    }

    /**
     * 通知监听自愈（里程碑 1 真机验收现场发现）：ColorOS 上 force-stop/深度冻结后常见
     * 「设置已授权但服务不再被 bind」——dumpsys notification 里 Allowed 列表有我们、
     * Live 列表没有，onNotificationPosted 从此静默丢失，用户完全无感。系统只在授权
     * 开关变更或自身重启时重绑；NotificationListenerService.requestRebind 是官方为
     * 服务意外断开后请求重绑准备的入口，这里把它接到 30s 看门狗上：
     * 已授权 + 未连接 → 主动请求重绑（限频 60s）。未授权时什么都不做，
     * 授权引导仍由 MainActivity 健康卡负责，这里不越权弹窗。
     */
    private fun maybeRebindNotificationListener() {
        if (NotificationEventService.connected.get()) return
        val ctx = appContext ?: return
        val now = SystemClock.elapsedRealtime()
        if (now - lastListenerRebindMs < 60_000L) return
        val component = ComponentName(ctx, NotificationEventService::class.java)
        val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
        if (!nm.isNotificationListenerAccessGranted(component)) return
        lastListenerRebindMs = now
        try {
            NotificationListenerService.requestRebind(component)
            Log.i(TAG, "watchdog: notification listener authorized but not connected, requested rebind")
            EventJournal.record("watchdog", "notification listener requestRebind")
        } catch (e: Exception) {
            Log.w(TAG, "notification listener requestRebind failed", e)
        }
    }

    private fun onConnectionStatus(
        status: WebSocketManager.ConnectionStatus,
        base: String,
    ) {
        lastStatus = status
        // B-4b：常驻通知正文跟随连接状态（断线/重连不再「谎报在线」），服务外同 id 原地更新。
        appContext?.let { ConnectionService.postStatusText(it, ConnectionService.statusTextFor(status)) }
        // B-15：持续断线计时起点；连上即清零并允许下一轮断线再告警。
        if (status == WebSocketManager.ConnectionStatus.CONNECTED) {
            disconnectedSinceMs = 0L
            disconnectNoticeShown = false
        } else if (disconnectedSinceMs == 0L) {
            disconnectedSinceMs = System.currentTimeMillis()
        }
        withActivity { it.applyConnectionStatus(status) }
        if (status != WebSocketManager.ConnectionStatus.CONNECTED) return
        resetFailoverEpisode()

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
        EventJournal.record("ws-connected", base)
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

    /**
     * PC 下发的 update_config 帧（当前仅通知正文白名单）。
     * 宿主侧已经过设备审批卡授权；这里解析、动态生效、持久化并回执 config_applied 事件。
     */
    private fun onUpdateConfigFrame(packages: List<String>) {
        val ctx = appContext ?: return
        val applied = com.dsh.mobilebridge.control.NotificationConfigStore.apply(ctx, packages)
        Log.i(TAG, "update_config applied=$applied packages=${packages.size}")
        val payload =
            mutableMapOf<String, Any?>(
                "kind" to "notification_content_packages",
                "packages" to com.dsh.mobilebridge.control.NotificationPolicy.contentPackages.toList().sorted(),
                "applied" to applied,
            )
        wsManager?.sendEvent(EventFrame(event = "config_applied", payload = payload))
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
        EventJournal.record("net-change", "transport=$transport")
        routeJob?.cancel()
        routeJob =
            scope.launch {
                if (locallyUnbound || !isPairedAndConsented()) return@launch
                if (transport == "lost") {
                    // 瞬断（息屏 WiFi 微断、蜂窝秒级切换）不立刻掐线：宽限期内网络恢复时，
                    // 新的 onNetworkChanged 会 cancel 本任务；持续 lost 才重连。
                    delay(NET_LOST_GRACE_MS)
                    if (currentTransport == "lost") wsManager?.forceReconnect("network-lost")
                    return@launch
                }
                val switched = evaluateRoute("network-$transport")
                if (switched) return@launch
                // socket 仍新鲜就保留连接。此前任意一次 onAvailable/onCapabilitiesChanged
                // 都无条件 forceReconnect——息屏亮屏触发的网络事件正是「回前台被强制重连」的主因。
                val manager = wsManager
                val fresh =
                    manager != null &&
                        lastStatus == WebSocketManager.ConnectionStatus.CONNECTED &&
                        SystemClock.elapsedRealtime() - manager.lastActivityElapsedMs() < NET_FLAP_KEEP_FRESH_MS
                if (!fresh) {
                    wsManager?.forceReconnect("network-$transport")
                } else {
                    EventJournal.record("route", "network-$transport: keep current (connection fresh)")
                    Log.i(TAG, "network-$transport: connection fresh, keep current channel")
                }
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
        val lanChannel = channels.firstOrNull { it.kind.equals("lan", ignoreCase = true) }
        val localNet = RouteSelector.isLocalNetwork(currentTransport)
        // B1 网段感知：手机在 192.168.1.x 的别人家 WiFi、LAN 通道指向 192.168.0.105 时，
        // 跨 /24 网段且无路由，TCP 必然不通——直接判死，跳过 800ms 探测白等。
        // 网段一致或无法判定（拿不到 IP/域名主机）时回退到真实探测。
        val phoneIp = currentWifiIp()
        val lanHost = lanChannel?.let { SubnetMatcher.hostOf(it.base) }
        val crossSubnet = SubnetMatcher.sameSubnet(phoneIp, lanHost) == false
        val primaryHealthyNow = SystemClock.elapsedRealtime() >= primaryUnhealthyUntilMs
        val lanReachable =
            when {
                !localNet || lanBase == null -> false
                crossSubnet -> {
                    EventJournal.record("route", "cross-subnet skip lan probe (phone=$phoneIp lan=$lanHost)")
                    false
                }
                else -> probeReachable(lanBase, LAN_PROBE_TIMEOUT_MS)
            }
        val decision =
            RouteSelector.best(
                channels = channels,
                currentBase = current,
                transport = currentTransport,
                lanReachable = lanReachable,
                primaryHealthy = primaryHealthyNow,
            )
        val target = decision.channel ?: return false
        // 粘性守卫：当前通道 WS 健康（CONNECTED）时，不为小幅 rank 改善切断健康连接。
        // 每次切通道都 connectInternal(forceUiReload=true) → WebView 整页 reload，
        // "看着看着页面就重载"比小幅 rank 收益更伤体验；只有候选通道 rank 严格优
        // ≥2 级（如蜂窝下 backup→primary）或当前通道在当前网络下不可用（rank=null）
        // 才放行。当前连接不健康（非 CONNECTED）时照旧切换。
        if (lastStatus == WebSocketManager.ConnectionStatus.CONNECTED) {
            val targetChannel = channels.firstOrNull { ChannelStore.normalize(it.base) == target.base }
            val currentChannel = channels.firstOrNull { ChannelStore.normalize(it.base) == current }
            val targetRank = targetChannel?.let {
                RouteSelector.rankOf(
                    kind = it.kind,
                    localNetwork = localNet,
                    lanReachable = lanReachable,
                    primaryHealthy = primaryHealthyNow,
                )
            }
            val currentRank = currentChannel?.let {
                RouteSelector.rankOf(
                    kind = it.kind,
                    localNetwork = localNet,
                    lanReachable = lanReachable,
                    primaryHealthy = primaryHealthyNow,
                )
            }
            if (!RouteSelector.shouldSwitchForRankGain(currentRank, targetRank)) {
                EventJournal.record(
                    "route-sticky",
                    "$reason: keep current (${currentChannel?.let { ChannelLabel.shortLabel(it.kind) } ?: current}), " +
                        "rank current=$currentRank target=$targetRank",
                )
                return false
            }
        }
        val now = SystemClock.elapsedRealtime()
        synchronized(routeLock) {
            if (now - lastRouteSwitchAtMs < ROUTE_SWITCH_MIN_INTERVAL_MS) return false
            lastRouteSwitchAtMs = now
        }
        EventJournal.record("route", "$reason: ${decision.reason}")
        Log.i(TAG, "$reason: ${decision.reason}")
        return switchToChannel(target.base, decision.reason)
    }

    /**
     * 取当前 WiFi/以太网接口的 IPv4（B1 用）。蜂窝下返回 null——
     * 蜂窝本来就不会去探 LAN，网段比较无意义。
     */
    private fun currentWifiIp(): String? {
        val ctx = appContext ?: return null
        return try {
            val cm = ctx.getSystemService(android.net.ConnectivityManager::class.java) ?: return null
            val network = cm.activeNetwork ?: return null
            val caps = cm.getNetworkCapabilities(network) ?: return null
            if (!caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_WIFI) &&
                !caps.hasTransport(android.net.NetworkCapabilities.TRANSPORT_ETHERNET)
            ) {
                return null
            }
            val link = cm.getLinkProperties(network) ?: return null
            link.linkAddresses
                .mapNotNull { it.address as? java.net.Inet4Address }
                .firstOrNull { !it.isLoopbackAddress }
                ?.hostAddress
        } catch (e: Exception) {
            Log.d(TAG, "currentWifiIp failed: ${e.message}")
            null
        }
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
                            // 只解冷却不无脑回切：HTTP 探测成功不代表 WS 更优，回切会整页
                            // reload WebView。保持当前健康连接，下次真实需要选路时
                            // RouteSelector 自然会选回主通道。仅当当前连接已断开/不健康时
                            // 才立即回切，避免备份通道死了卡在备份。
                            val stay = shouldStayOnCurrentAfterRecovery(lastStatus)
                            EventJournal.record(
                                "primary-recovered",
                                "streak=$streak base=$primaryBase ${if (stay) "stay-on-current" else "switch-back"}",
                            )
                            if (!stay) switchToChannel(primaryBase, "公网通道恢复")
                            break
                        }
                    } else {
                        streak = 0
                        intervalMs = min(intervalMs * 2, PRIMARY_RECOVERY_MAX_INTERVAL_MS)
                    }
                }
            }
    }

    /**
     * 主通道恢复后的去留判定（纯逻辑，便于单测）：
     * 当前 WS 健康（CONNECTED）→ 留在当前通道，不为 HTTP 探测成功整页 reload；
     * 非 CONNECTED（断开/重连中/连接中）→ 立即回切主通道，避免备份通道死了卡在备份。
     * 健康连接上的"是否该挪回更优通道"由 evaluateRoute 的粘性守卫按 rank 决定。
     */
    internal fun shouldStayOnCurrentAfterRecovery(
        status: WebSocketManager.ConnectionStatus,
    ): Boolean = status == WebSocketManager.ConnectionStatus.CONNECTED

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
            if (frame.cancel) {
                PhoneNotify.cancel(ctx, kind = frame.kind, notificationId = frame.notificationId, sessionId = frame.sessionId)
                return
            }
            PhoneNotify.show(
                ctx,
                kind = frame.kind,
                title = frame.title,
                body = frame.body,
                notificationId = frame.notificationId,
                ongoing = frame.ongoing,
                sessionId = frame.sessionId,
                approvalId = frame.approvalId,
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
        watchdogJob?.cancel()
        watchdogJob = null
        wsManager?.disconnect()
        wsManager = null
        com.dsh.mobilebridge.control.PersonalAgentBus.unbind()
        reliableSender?.detach()
        // B-12：连接停止时清掉软恢复钩子，避免悬空回调打到新一轮恢复。
        onChannelsRefreshed = null
        activeBase = null
        recoveryJob?.cancel()
        recoveryJob = null
        routeJob?.cancel()
        routeJob = null
        networkMonitor?.stop()
        networkMonitor = null
        AccessibilityServiceImpl.eventSender = null
        NotificationEventService.eventSender.set(null)
        stateEventSender?.stop()
        stateEventSender = null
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
    private const val WATCHDOG_INTERVAL_MS = 30_000L
    private const val WATCHDOG_PENDING_STALL_MS = 90_000L
    private const val WATCHDOG_IDLE_STALL_MS = 300_000L
    private const val NET_LOST_GRACE_MS = 10_000L
    private const val NET_FLAP_KEEP_FRESH_MS = 60_000L
    private const val DISCONNECT_NOTICE_AFTER_MS = 30_000L
}
