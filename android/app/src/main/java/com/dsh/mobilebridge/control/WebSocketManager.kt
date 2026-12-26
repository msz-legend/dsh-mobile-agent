// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import android.util.Log
import com.dsh.mobilebridge.InstructionExecutor
import com.dsh.mobilebridge.prepareResultData
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.random.Random

/**
 * Dedicated WebSocket control channel client.
 * - Carries device token as Cookie: dmb=<token>
 * - App-layer ping/pong heartbeat: 2 misses => disconnect + reconnect
 * - Exponential backoff with jitter, 1s -> 30s cap
 * - Only sends result/event frames (and ping/pong); never sends instruction frames.
 */
class WebSocketManager(
    private val wsUrl: String,
    private val deviceToken: String,
    private val executor: InstructionExecutor,
    private val pending: PendingInstructionStore,
    private val onStatusChange: (ConnectionStatus) -> Unit = {},
    /** 画像上报（任务 5/8）：连接建立时把设备能力画像发给 PC 只读缓存。 */
    private val profileProvider: (() -> String?)? = null,
    /** PC 下发 switch_channel 帧：交给宿主切到新 base（白名单校验由宿主做）。 */
    private val onSwitchChannel: ((base: String, label: String) -> Unit)? = null,
    /**
     * 连续重连失败达阈值（FAILOVER_AFTER_FAILURES）后请求容灾轮换。
     * 宿主返回 true 表示已切到另一通道并重建了 manager（本连接的后续重连应停止）。
     */
    private val onFailover: (() -> Boolean)? = null,
    /**
     * 服务端判定设备令牌失效（HTTP 401 Unauthorized）——通常是桌面端已撤销该设备。
     * 回调切到主线程执行；宿主应清除本地 token 回到未配对态，避免用僵尸 token 反复重连/白屏。
     */
    private val onUnauthorized: (() -> Unit)? = null,
    /**
     * PC 下发的手机通知（会话完成 / 需要澄清 / 工具审批）。
     * 回调里只做轻量动作（发系统通知），绝不阻塞 WS 读线程；seq 由 App 侧去重。
     */
    private val onNotify: ((NotifyFrame) -> Unit)? = null,
    /** PC 广播通道变化（channels_changed）：宿主重拉通道列表并重选路。 */
    private val onChannelsChanged: (() -> Unit)? = null,
    /** PC 推送的个人智能体状态快照与动作回执（已认证连接上的只读数据面帧）。 */
    private val onPersonalAgentState: ((org.json.JSONObject) -> Unit)? = null,
    // 配置帧回调（当前仅通知正文白名单）：返回 applied 结果供日志与回执。
    private val onUpdateConfig: ((packages: List<String>) -> Unit)? = null,
    /** 出站事件可靠队列：连上重放、收到 ACK 出队、断线保留。 */
    private val reliableSender: ReliableSender? = null,
) {
    enum class ConnectionStatus { CONNECTING, CONNECTED, DISCONNECTED, RECONNECTING }

    /** PC `{"type":"notify"}` 帧在 App 侧的解码形态（与 FrameCodec.ParsedFrame.Notify 对齐）。
     *  cancel=true 表示撤下同槽通知而非弹出。 */
    data class NotifyFrame(
        val seq: Long,
        val kind: String,
        val title: String,
        val body: String,
        val sessionId: String?,
        val notificationId: Int?,
        val ongoing: Boolean,
        val cancel: Boolean = false,
        val approvalId: String? = null,
    )

    private val seenNotifySeq = LinkedHashSet<Long>()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val client =
        OkHttpClient
            .Builder()
            .pingInterval(20, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .connectTimeout(8, TimeUnit.SECONDS)
            .build()

    private var webSocket: WebSocket? = null
    private var reconnectAttempt = 0

    /** 跨重连周期的连续失败计数（onOpen 清零）；用于触发通道自动容灾。 */
    private var consecutiveFailures = 0

    @Volatile private var intentionalDisconnect = false

    @Volatile private var appPingMisses = 0

    // 单飞（single-flight）：同一时刻只允许一个连接/重连任务，避免回调风暴。
    private var connectJob: Job? = null
    private var reconnectJob: Job? = null
    private var heartbeatJob: Job? = null
    private val connectionLock = Any()

    // 代次号：旧 socket 的迟到回调（onOpen/onFailure/onClosed）一律忽略，
    // 避免竞态下用 ws !== webSocket 判断时 onOpen 早于赋值发生。
    private var generation = 0

    @Volatile
    private var currentStatus = ConnectionStatus.DISCONNECTED
        set(value) {
            field = value
            onStatusChange(value)
        }

    fun connect() {
        synchronized(connectionLock) {
            intentionalDisconnect = false
            // 已有连接、正在连接或已有重连任务时不再发起新连接。
            if (webSocket != null || (connectJob?.isActive == true) || (reconnectJob?.isActive == true)) return
            connectJob =
                scope.launch {
                    try {
                        openWebSocket()
                    } finally {
                        connectJob = null
                    }
                }
        }
    }

    fun disconnect() {
        intentionalDisconnect = true
        generation++ // 让当前 socket 的迟到回调全部失效
        reliableSender?.detach()
        currentStatus = ConnectionStatus.DISCONNECTED
        synchronized(connectionLock) {
            connectJob?.cancel()
            connectJob = null
            reconnectJob?.cancel()
            reconnectJob = null
        }
        heartbeatJob?.cancel()
        heartbeatJob = null
        webSocket?.cancel()
        webSocket = null
    }

    /**
     * 网络切换（Wi-Fi ↔ 4G/5G）后立即重连，不等 20s×2 心跳超时。
     *
     * 旧 socket 的 TCP 四元组随 IP 变化已失效；代次号 ++ 让其迟到回调全部作废，
     * 退避计数清零（新网络从头开始），不做 dwell 直接建连。
     * WebView 里的 SSE（审批卡）由浏览器 EventSource 自行重连，cookie 绑域名不变，
     * 故这里无需触碰 WebView。
     */
    fun forceReconnect(reason: String = "network-changed") {
        if (intentionalDisconnect) return
        Log.i(TAG, "forceReconnect: $reason")
        synchronized(connectionLock) {
            reconnectJob?.cancel()
            reconnectJob = null
            connectJob?.cancel()
            connectJob = null
            generation++
            webSocket?.cancel()
            webSocket = null
            reliableSender?.detach()
            reconnectAttempt = 0
            currentStatus = ConnectionStatus.RECONNECTING
            connectJob =
                scope.launch {
                    try {
                        openWebSocket()
                    } finally {
                        connectJob = null
                    }
                }
        }
        heartbeatJob?.cancel()
        heartbeatJob = null
    }

    private fun openWebSocket() {
        if (intentionalDisconnect) return
        val gen = ++generation
        val request =
            Request
                .Builder()
                .url(wsUrl)
                .addHeader("Cookie", "dmb=$deviceToken")
                .build()

        currentStatus = if (reconnectAttempt == 0) ConnectionStatus.CONNECTING else ConnectionStatus.RECONNECTING

        webSocket =
            client.newWebSocket(
                request,
                object : WebSocketListener() {
                    override fun onOpen(
                        ws: WebSocket,
                        response: Response,
                    ) {
                        if (gen != generation || intentionalDisconnect) {
                            ws.cancel()
                            return
                        }
                        reconnectAttempt = 0
                        consecutiveFailures = 0
                        appPingMisses = 0
                        markActivity()
                        currentStatus = ConnectionStatus.CONNECTED
                        EventJournal.record("ws-open", wsUrl)
                        Log.i(TAG, "WebSocket connected: $wsUrl")
                        startAppHeartbeat(ws)
                        reliableSender?.attach { text -> ws.send(text) }
                        // 画像上报：best-effort，失败不影响控制通道。
                        try {
                            profileProvider?.invoke()?.let { json ->
                                send(ws, "{\"type\":\"profile\",\"profile\":$json}")
                                Log.i(TAG, "Capability profile reported")
                            }
                        } catch (e: Exception) {
                            Log.w(TAG, "Profile report failed: ${e.message}")
                        }
                    }

                    override fun onMessage(
                        ws: WebSocket,
                        text: String,
                    ) {
                        if (gen != generation || intentionalDisconnect) return
                        markActivity()
                        handleTextMessage(ws, text)
                    }

                    override fun onMessage(
                        ws: WebSocket,
                        bytes: ByteString,
                    ) {
                        // Security: phone ignores all binary frames from PC; screenshots are phone -> PC only.
                        Log.w(TAG, "Ignored binary frame from server")
                    }

                    override fun onClosing(
                        ws: WebSocket,
                        code: Int,
                        reason: String,
                    ) {
                        ws.close(1000, null)
                    }

                    override fun onFailure(
                        ws: WebSocket,
                        t: Throwable,
                        response: Response?,
                    ) {
                        if (gen != generation || intentionalDisconnect) return
                        EventJournal.record("ws-fail", "${t.message ?: t.javaClass.simpleName} code=${response?.code ?: "-"}")
                        Log.w(TAG, "WebSocket failure: ${t.message}")
                        // 401 = 设备令牌已被桌面端撤销。立刻停掉本连接并通知宿主清除本地 token，
                        // 否则会用僵尸 token 无限重连 + WebView 白屏，用户也看不到扫码入口。
                        if (response?.code == 401) {
                            intentionalDisconnect = true
                            webSocket = null
                            reliableSender?.detach()
                            scope.launch(Dispatchers.Main) { onUnauthorized?.invoke() }
                            return
                        }
                        webSocket = null
                        reliableSender?.detach()
                        scheduleReconnect()
                    }

                    override fun onClosed(
                        ws: WebSocket,
                        code: Int,
                        reason: String,
                    ) {
                        if (gen != generation || intentionalDisconnect) return
                        webSocket = null
                        reliableSender?.detach()
                        if (!intentionalDisconnect) scheduleReconnect()
                    }
                },
            )
    }

    private fun handleTextMessage(
        ws: WebSocket,
        text: String,
    ) {
        when (val parsed = FrameCodec.parseText(text)) {
            is FrameCodec.ParsedFrame.Instruction -> {
                // Security: only PC sends instruction frames. Execute after blacklist check in executor.
                scope.launch { executeInstruction(ws, parsed.frame) }
            }

            is FrameCodec.ParsedFrame.Ping -> {
                send(ws, FrameCodec.encodePong())
            }

            is FrameCodec.ParsedFrame.Pong -> {
                appPingMisses = 0
            }

            is FrameCodec.ParsedFrame.Event -> {
                // Security: events are phone -> PC only. Never process server-sent events.
                Log.w(TAG, "Ignored event frame from server")
            }

            is FrameCodec.ParsedFrame.SwitchChannel -> {
                // PC 主动要求切换通道；base 白名单校验由宿主（持有通道列表）完成。
                Log.i(TAG, "switch_channel requested: ${parsed.base}")
                onSwitchChannel?.invoke(parsed.base, parsed.label)
            }

            is FrameCodec.ParsedFrame.Notify -> {
                dispatchNotify(parsed)
            }

            is FrameCodec.ParsedFrame.Ack -> {
                reliableSender?.onAck(parsed.frame.eventId)
            }

            is FrameCodec.ParsedFrame.ChannelsChanged -> {
                Log.i(TAG, "channels_changed received")
                try {
                    onChannelsChanged?.invoke()
                } catch (e: Exception) {
                    Log.e(TAG, "onChannelsChanged callback failed", e)
                }
            }

            is FrameCodec.ParsedFrame.UpdateConfig -> {
                try {
                    onUpdateConfig?.invoke(parsed.packages)
                } catch (e: Exception) {
                    Log.e(TAG, "onUpdateConfig callback failed", e)
                }
            }

            is FrameCodec.ParsedFrame.PersonalAgentState -> {
                try {
                    onPersonalAgentState?.invoke(parsed.json)
                } catch (e: Exception) {
                    Log.e(TAG, "onPersonalAgentState callback failed", e)
                }
            }

            is FrameCodec.ParsedFrame.Unknown -> {
                Log.w(TAG, "Unknown frame type received")
            }
        }
    }

    /** PC notify 帧 → 通知回调；按 seq 去重（重连重放不重复弹），异常绝不打断读线程。 */
    private fun dispatchNotify(parsed: FrameCodec.ParsedFrame.Notify) {
        val frame =
            NotifyFrame(
                seq = parsed.seq,
                kind = parsed.kind,
                title = parsed.title,
                body = parsed.body,
                sessionId = parsed.sessionId,
                notificationId = parsed.notificationId,
                ongoing = parsed.ongoing,
                cancel = parsed.cancel,
                approvalId = parsed.approvalId,
            )
        if (frame.seq > 0L) {
            if (seenNotifySeq.contains(frame.seq)) {
                Log.i(TAG, "notify ${frame.seq} already shown, skip")
                return
            }
            seenNotifySeq.add(frame.seq)
            while (seenNotifySeq.size > MAX_SEEN_SEQ) {
                val oldest = seenNotifySeq.first()
                seenNotifySeq.remove(oldest)
            }
        }
        Log.i(TAG, "notify received: kind=${frame.kind} seq=${frame.seq}")
        try {
            onNotify?.invoke(frame)
        } catch (e: Exception) {
            Log.e(TAG, "notify callback failed", e)
        }
    }

    private suspend fun executeInstruction(
        ws: WebSocket,
        frame: InstructionFrame,
    ) {
        // Idempotency: replay last result for duplicate instructionId (§2.4)
        if (pending.alreadyHandled(frame.instructionId)) {
            if (pending.isInFlight(frame.instructionId)) {
                val inFlight = ResultFrame(frame.instructionId, "error", error = ErrorInfo("duplicate", "instruction in flight"))
                send(ws, FrameCodec.encodeResult(inFlight))
            } else {
                pending.lastResult(frame.instructionId)?.let { cached ->
                    val rawData = pending.lastRawData(frame.instructionId)
                    if (rawData != null) {
                        send(ws, FrameCodec.encodeResultWithData(cached, rawData))
                    } else {
                        send(ws, FrameCodec.encodeResult(cached))
                    }
                }
            }
            return
        }

        pending.markInFlight(frame.instructionId)

        val actionResult =
            try {
                withContext(Dispatchers.IO) {
                    withTimeout(frame.timeoutMs) { executor.run(frame) }
                }
            } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
                ActionResult.Fail("timeout", "Instruction timed out")
            } catch (e: Exception) {
                ActionResult.Fail("execution_error", e.message ?: "Unknown error")
            }

        val resultFrame =
            when (actionResult) {
                is ActionResult.Ok -> {
                    ResultFrame(frame.instructionId, "ok", data = actionResult.data)
                }

                is ActionResult.Fail -> {
                    ResultFrame(
                        frame.instructionId,
                        "error",
                        error = ErrorInfo(actionResult.code, actionResult.message),
                    )
                }
            }

        // Screenshot/observe: send result frame (resolves PC pending) first, then binary image frame.
        val dataJson = if (resultFrame.status == "ok") prepareResultData(frame.action, actionResult) else null
        pending.store(frame.instructionId, resultFrame, dataJson)

        if (resultFrame.status == "ok" && frame.action in setOf("screenshot", "observe")) {
            val ok = actionResult as ActionResult.Ok
            val imageBytes =
                ok.data["imageBytes"] as? ByteArray
                    ?: (ok.data["imageBase64"] as? String)?.let { android.util.Base64.decode(it, android.util.Base64.NO_WRAP) }
            if (imageBytes != null) {
                if (dataJson != null) send(ws, FrameCodec.encodeResultWithData(resultFrame, dataJson))
                send(ws, FrameCodec.encodeScreenshotFrame(frame.instructionId, imageBytes))
                return
            }
        }

        if (dataJson != null) {
            send(ws, FrameCodec.encodeResultWithData(resultFrame, dataJson))
        } else {
            send(ws, FrameCodec.encodeResult(resultFrame))
        }
    }

    private fun send(
        ws: WebSocket,
        text: String,
    ) {
        try {
            ws.send(text)
        } catch (e: Exception) {
            Log.e(TAG, "Send failed", e)
        }
    }

    private fun send(
        ws: WebSocket,
        bytes: ByteArray,
    ) {
        try {
            ws.send(ByteString.of(*bytes))
        } catch (e: Exception) {
            Log.e(TAG, "Send binary failed", e)
        }
    }

    private fun startAppHeartbeat(ws: WebSocket) {
        heartbeatJob?.cancel()
        heartbeatJob =
            scope.launch {
                val myGen = generation
                while (currentStatus == ConnectionStatus.CONNECTED && !intentionalDisconnect && isActive) {
                    delay(20_000L)
                    if (currentStatus != ConnectionStatus.CONNECTED || generation != myGen) break
                    appPingMisses++
                    if (appPingMisses >= 2) {
                        EventJournal.record("ws-timeout", "2 app pings without pong")
                        Log.w(TAG, "2 app-layer pings without pong, reconnecting")
                        generation++
                        webSocket = null
                        reliableSender?.detach()
                        ws.cancel()
                        markActivity()
                        scheduleReconnect()
                        break
                    }
                    markActivity()
                    send(ws, FrameCodec.encodePing())
                }
            }
    }

    private fun scheduleReconnect() {
        if (intentionalDisconnect) return
        synchronized(connectionLock) {
            if (reconnectJob?.isActive == true) return // 已有重连任务在跑，不再叠加
            currentStatus = ConnectionStatus.RECONNECTING
            reconnectJob =
                scope.launch {
                    try {
                        consecutiveFailures++
                        // 连续失败达阈值：请求宿主轮换到另一条通道。宿主切通道会重建
                        // WebSocketManager（旧的被 disconnect），故这里应停止本连接重连。
                        if (consecutiveFailures >= FAILOVER_AFTER_FAILURES) {
                            EventJournal.record("failover", "after $consecutiveFailures failures on $wsUrl")
                            // 宿主容灾回调会走到 connectNow()/loadWebUi()/showWebLoading()，
                            // 直接触碰 WebView 与 View。此协程运行在 Dispatchers.IO，
                            // 必须切回主线程，否则会抛
                            // ViewRootImpl$CalledFromWrongThreadException 导致进程闪退。
                            val switched = withContext(Dispatchers.Main) { onFailover?.invoke() == true }
                            if (switched) {
                                Log.i(TAG, "failover to another channel; stop reconnecting this one")
                                return@launch
                            }
                            // 无可用候选：不要无限加速重试，把计数钳制在阈值避免每次都回调。
                            consecutiveFailures = FAILOVER_AFTER_FAILURES - 1
                        }
                        val delayMs = min(1000L * (1L shl min(reconnectAttempt, 4)), 15_000L)
                        val jitter = Random.nextLong(0, 200)
                        delay(delayMs + jitter)
                        reconnectAttempt++
                        if (!intentionalDisconnect) openWebSocket()
                    } finally {
                        reconnectJob = null
                    }
                }
        }
    }

    /** 当前重连尝试序号（0 = 首连），供加载遮罩展示进度。 */
    val reconnectAttemptCount: Int
        get() = reconnectAttempt

    /**
     * 最近一次 WS 活动（onOpen/任何收帧/发送 ping）的 elapsedRealtime。
     * B3 看门狗用它判断「假在线」：CONNECTED 但长时间无活动 → 冻结网络下的死链。
     */
    private var lastActivityElapsedMs = 0L

    fun lastActivityElapsedMs(): Long = lastActivityElapsedMs

    private fun markActivity() {
        lastActivityElapsedMs = android.os.SystemClock.elapsedRealtime()
    }

    /** 下一次重连预计延迟（毫秒）；无重连任务在跑（首连/已连）时为 null。 */
    fun nextReconnectDelayMs(): Long? =
        if (reconnectJob?.isActive == true) {
            min(1000L * (1L shl min(reconnectAttempt, 4)), 15_000L)
        } else {
            null
        }

    /** Send an event frame (phone -> PC only). Called by AccessibilityServiceImpl. */
    fun sendEvent(event: EventFrame) {
        val sender = reliableSender
        if (sender != null) {
            // 先落盘再发送：断线/进程被杀都不丢，重连后按序重放。
            sender.submit(event)
            return
        }
        val ws = webSocket
        if (ws != null) {
            send(ws, FrameCodec.encodeEvent(event))
        } else {
            Log.d(TAG, "No WebSocket; dropped event: ${event.event}")
        }
    }

    /** 在已认证控制连接上发送一帧个人智能体数据面文本；离线返回 false，不缓存。 */
    fun sendPersonalAgentFrame(text: String): Boolean {
        val ws = webSocket ?: return false
        return try {
            ws.send(text)
            true
        } catch (e: Exception) {
            Log.e(TAG, "sendPersonalAgentFrame failed", e)
            false
        }
    }

    companion object {
        private const val TAG = "WebSocketManager"

        /** 同一次进程内已弹过的最大 seq：重连/重放时 PC 重发通知不会重复弹。 */
        private const val MAX_SEEN_SEQ = 512

        /** 连续重连失败多少次后触发通道容灾（每次间隔 1s→2s→4s...，约 3-7s）。
         *  2 次阈值过敏感：主通道短暂抖动就切到备份，叠加主通道恢复回切形成 flapping。
         *  提高到 3 次让瞬时抖动被退避重连吸收（累计约 3s→7s→15s）。 */
        private const val FAILOVER_AFTER_FAILURES = 3
    }
}
