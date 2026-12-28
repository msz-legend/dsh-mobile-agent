// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.accessibilityservice.GestureDescription
import android.annotation.TargetApi
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.graphics.Path
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.dsh.mobilebridge.control.ActionResult
import com.dsh.mobilebridge.control.EventFrame
import com.dsh.mobilebridge.control.Selector
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference

class AccessibilityServiceImpl : AccessibilityService() {

    companion object {
        private const val TAG = "AccessibilityServiceImpl"
        val serviceRef = AtomicReference<AccessibilityServiceImpl?>(null)
        @Volatile var eventSender: ((EventFrame) -> Unit)? = null
    }

    @Volatile private var connected = false
    private val uiEvents = MutableStateFlow(0L)
    private var displayManager: DisplayManager? = null
    private var lastForegroundPackage: String? = null
    private var lastForegroundEmit = 0L
    private val displayListener = object : DisplayManager.DisplayListener {
        override fun onDisplayAdded(displayId: Int) = Unit
        override fun onDisplayRemoved(displayId: Int) = Unit
        override fun onDisplayChanged(displayId: Int) {
            if (displayId == Display.DEFAULT_DISPLAY) emitScreenState()
        }
    }

    /**
     * 解锁只发生在钥匙屏内部状态变化，屏幕可能全程点亮（充电座场景），DisplayListener 不会触发。
     * 补 ACTION_USER_PRESENT（受保护系统广播，仅 system_server 可发）重报一次 screen_state，
     * 否则 PC tracker 会一直停留在 locked=true，把解锁后的正常操作也误交还。
     */
    private val userPresentReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            emitScreenState()
        }
    }
    private var userPresentRegistered = false

    override fun onServiceConnected() {
        super.onServiceConnected()
        connected = true
        serviceRef.set(this)
        // 健康卡自检：持久化「曾成功绑定过」标记。系统升级/重置把授权清空后，
        // 健康卡据此区分「授权被清除」与「从未开启」。apply() 异步落盘，不阻塞连接回调。
        try {
            SecurePrefsProvider.appPrefs(applicationContext)
                .edit()
                .putBoolean(SecurePrefsProvider.KEY_A11Y_EVER_BOUND, true)
                .apply()
        } catch (t: Throwable) {
            Log.w(TAG, "persist a11y ever-bound marker failed", t)
        }
        // 通知 keeper「已健康连上」：重置失败计数并记稳定起点，避免历史退避卡住后续恢复。
        // 用可选引用：Application 未初始化 keeper（如某些测试/进程恢复路径）时静默跳过。
        DshApplication.a11yKeeper()?.onConnected()
        PowerManagerHolder.context = applicationContext
        // 多窗口选择器需要 interactive windows；XML 已声明，运行时再兜底一次（保留既有 flags）。
        serviceInfo?.let { info ->
            info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            serviceInfo = info
        }
        Log.i(TAG, "Accessibility service connected")
        val dm = applicationContext.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager
        displayManager = dm
        if (dm != null) {
            try {
                dm.registerDisplayListener(displayListener, null)
            } catch (e: Exception) {
                Log.w(TAG, "registerDisplayListener failed", e)
            }
        }
        emitScreenState()
        // 解锁事件补报：注册失败不影响主流程（部分 ROM 限制时 PC 侧仍能用 isInteractive 兜底）。
        try {
            registerReceiver(userPresentReceiver, IntentFilter(Intent.ACTION_USER_PRESENT))
            userPresentRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "register USER_PRESENT receiver failed", e)
        }
        sendEvent("accessibility_enabled")
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event != null) {
            uiEvents.value = uiEvents.value + 1
            emitForegroundApp(event)
        }
        // 录制式示范（D4）：录制期间把用户实际操作转成可复用 step。
        if (event == null || !DemonstrationRecorder.isRecording()) return
        val type = event.eventType
        if (type != android.view.accessibility.AccessibilityEvent.TYPE_VIEW_CLICKED &&
            type != android.view.accessibility.AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED) return
        var src: AccessibilityNodeInfo? = null
        try {
            src = event.source as? AccessibilityNodeInfo
            val rid = src?.viewIdResourceName
            val cls = src?.className?.toString()
            val pkg = event.packageName?.toString()
            val text = when (type) {
                android.view.accessibility.AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED ->
                    event.text?.takeIf { it.isNotEmpty() }?.joinToString("") { it.toString() }
                else -> src?.text?.toString()
            }
            val mappedType = when (type) {
                android.view.accessibility.AccessibilityEvent.TYPE_VIEW_CLICKED -> TYPE_VIEW_CLICKED
                android.view.accessibility.AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED -> TYPE_TEXT_CHANGED
                else -> -1
            }
            DemonstrationRecorder.onEvent(RecordedEvent(mappedType, cls, rid, text, pkg))
        } catch (_: Exception) {
            // 节点已回收等竞态：跳过该事件，不中断录制。
        } finally {
            // 关键：无障碍事件节点必须回收，否则 Binder 引用表累积 → 进程 D 状态死锁。
            src?.recycle()
        }
    }

    /** 只上报前台包名，不读窗口文本；1 秒节流，避免事件风暴。 */
    private fun emitForegroundApp(event: AccessibilityEvent) {
        if (event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        val now = System.currentTimeMillis()
        if (pkg == lastForegroundPackage && now - lastForegroundEmit < 1_000L) return
        lastForegroundPackage = pkg
        lastForegroundEmit = now
        sendEvent("foreground_app", mapOf("packageName" to pkg, "changed" to true))
    }

    /** 真实屏幕状态来自 Display.getState()，与 PowerManager.isInteractive 分离。 */
    private fun emitScreenState() {
        val state = PowerManagerHolder.screenState()
        sendEvent("screen_state", mapOf(
            "state" to state,
            "isInteractive" to PowerManagerHolder.isScreenOn(),
            // shadow 交还闭环（spec S4/AC4.7）：PC 侧 tracker 把这两布尔经 event-envelope
            // 透传后随敏感动词回传给守护，锁屏态下守护拒绝注入并返回 -32007。
            "locked" to PowerManagerHolder.isKeyguardLocked(),
            "secure" to PowerManagerHolder.isKeyguardSecureNow()
        ))
    }

    override fun onInterrupt() {
        Log.w(TAG, "Accessibility service interrupted")
    }

    override fun onUnbind(intent: Intent?): Boolean {
        connected = false
        serviceRef.set(null)
        // 断开时刻是 keeper 判断是否进入「无法运行」态的起点，必须先于其它清理逻辑记录。
        DshApplication.a11yKeeper()?.onDisconnected()
        displayManager?.let {
            try {
                it.unregisterDisplayListener(displayListener)
            } catch (_: Exception) {
                // ignore
            }
        }
        displayManager = null
        if (userPresentRegistered) {
            try {
                unregisterReceiver(userPresentReceiver)
            } catch (_: Exception) {
                // 已随进程/注册表失效，忽略
            }
            userPresentRegistered = false
        }
        // 不再置 null：holder 持有的是 applicationContext，与服务生命周期无关，置空反而让
        // show_notification / get_state 在服务重启窗口期误报 permission_lost（DshApplication.onCreate 已注入）。
        sendEvent("accessibility_disabled")
        Log.i(TAG, "Accessibility service unbound")
        return super.onUnbind(intent)
    }

    fun isServiceConnected(): Boolean = connected && serviceRef.get() === this

    private fun sendEvent(name: String, payload: Map<String, Any?> = emptyMap()) {
        try {
            eventSender?.invoke(EventFrame(name, payload))
        } catch (e: Exception) {
            Log.e(TAG, "Failed to send event: $name", e)
        }
    }

    /** 多根候选：当前活动窗口 + 所有 interactive windows，按节点身份去重。 */
    private fun rootCandidates(): List<AccessibilityNodeInfo> {
        val roots = mutableListOf<AccessibilityNodeInfo>()
        rootInActiveWindow?.let { roots.add(it) }
        val windows = windows
        try {
            windows.forEach { window ->
                val root = window.root ?: return@forEach
                if (roots.none { it === root }) roots.add(root)
            }
        } finally {
            windows.forEach { it.recycle() }
        }
        return roots
    }

    private fun findMatchingNodes(
        selector: Selector,
        roots: List<AccessibilityNodeInfo> = rootCandidates()
    ): List<AccessibilityNodeInfo> {
        val result = mutableListOf<AccessibilityNodeInfo>()
        roots.forEach { root -> collectMatching(root, selector, result, 0) }
        return result
    }

    private fun collectMatching(
        node: AccessibilityNodeInfo?,
        selector: Selector,
        out: MutableList<AccessibilityNodeInfo>,
        depth: Int
    ) {
        if (node == null || depth > 50) return
        if (matchesSelector(node, selector)) out.add(node)
        for (i in 0 until node.childCount) {
            collectMatching(node.getChild(i), selector, out, depth + 1)
        }
    }

    private fun matchesSelector(node: AccessibilityNodeInfo, selector: Selector): Boolean {
        val by = selector.by.lowercase()
        val value = selector.value
        fun text() = node.text?.toString()
        fun desc() = node.contentDescription?.toString()
        fun rid() = node.viewIdResourceName
        fun cls() = node.className?.toString()
        return when (by) {
            "text" -> text() == value
            "resourceid" -> rid() == value
            "description" -> desc() == value
            "class" -> cls() == value
            "package" -> node.packageName?.toString() == value
            "text_contains" -> text()?.contains(value) == true
            "resourceid_contains" -> rid()?.contains(value) == true
            "description_contains" -> desc()?.contains(value) == true
            "class_contains" -> cls()?.contains(value) == true
            "regex" -> runCatching { Regex(value, RegexOption.IGNORE_CASE) }
                .getOrNull()
                ?.let { r -> listOf(text(), desc(), rid(), cls()).any { it != null && r.containsMatchIn(it) } }
                ?: false
            "clickable" -> boolValue(value)?.let { node.isClickable == it } ?: false
            "editable" -> boolValue(value)?.let { node.isEditable == it } ?: false
            "checked" -> boolValue(value)?.let { node.isChecked == it } ?: false
            else -> false
        }
    }

    private fun boolValue(value: String): Boolean? = when (value.trim().lowercase()) {
        "true" -> true
        "false" -> false
        else -> null
    }

    /** Resolve selector: 0 -> node_not_found; >1 without index -> ambiguous_match. */
    private fun resolveNode(
        selector: Selector,
        roots: List<AccessibilityNodeInfo> = rootCandidates()
    ): Pair<AccessibilityNodeInfo?, ActionResult.Fail?> {
        val matches = findMatchingNodes(selector, roots)
        when {
            matches.isEmpty() -> return Pair(null, ActionResult.Fail("node_not_found", "未找到目标控件: ${selector.by}=${selector.value}"))
            matches.size > 1 && selector.matchIndex == null -> return Pair(null, ActionResult.Fail("ambiguous_match", "多个匹配 (${matches.size})，请指定 matchIndex"))
        }
        val index = selector.matchIndex ?: 0
        if (index < 0 || index >= matches.size) {
            return Pair(null, ActionResult.Fail("ambiguous_match", "matchIndex 超出范围: $index"))
        }
        return Pair(matches[index], null)
    }

    suspend fun tap(selector: Selector?, x: Float?, y: Float?): ActionResult {
        val roots = rootCandidates()
        val pkg = roots.firstNotNullOfOrNull { it.packageName?.toString() }
        return when {
            x != null && y != null -> {
                val path = Path().apply { moveTo(x, y) }
                val gesture = GestureDescription.Builder()
                    .addStroke(GestureDescription.StrokeDescription(path, 0, 50L))
                    .build()
                if (dispatchGestureSafe(gesture)) ActionResult.Ok(mapOf("matchedNode" to null, "appPackage" to pkg))
                else ActionResult.Fail("gesture_failed", "Failed to dispatch tap gesture")
            }
            selector != null -> {
                val (node, err) = resolveNode(selector, roots)
                if (err != null) return err
                if (node == null) return ActionResult.Fail("node_not_found", "Node not found")
                val ok = node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                val clickedPkg = node.packageName?.toString() ?: pkg
                node.recycle()
                if (ok) ActionResult.Ok(mapOf("matchedNode" to true, "appPackage" to clickedPkg))
                else ActionResult.Fail("action_failed", "ACTION_CLICK failed")
            }
            else -> ActionResult.Fail("invalid_payload", "Either selector or x/y is required")
        }
    }

    suspend fun inputText(text: String, selector: Selector?): ActionResult {
        val node: AccessibilityNodeInfo?
        if (selector != null) {
            val (n, err) = resolveNode(selector)
            if (err != null) return err
            node = n
        } else {
            node = findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
        }
        if (node == null) return ActionResult.Fail("node_not_found", "No focused input node")
        val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
        }
        val ok = node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        val focusedNode = mapOf("className" to node.className?.toString(), "resourceId" to node.viewIdResourceName)
        node.recycle()
        return if (ok) ActionResult.Ok(mapOf("focusedNode" to focusedNode))
        else ActionResult.Fail("action_failed", "ACTION_SET_TEXT failed")
    }

    suspend fun swipe(fromX: Float, fromY: Float, toX: Float, toY: Float, durationMs: Long): ActionResult {
        val duration = durationMs.coerceIn(50L, 5000L)
        val path = Path().apply { moveTo(fromX, fromY); lineTo(toX, toY) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0, duration))
            .build()
        val pkg = rootCandidates().firstNotNullOfOrNull { it.packageName?.toString() }
        return if (dispatchGestureSafe(gesture, fromX, fromY, toX, toY, duration, pkg)) ActionResult.Ok(emptyMap())
        else ActionResult.Fail("gesture_failed", "Failed to dispatch swipe gesture")
    }

    private suspend fun dispatchGestureSafe(
        gesture: GestureDescription,
        fromX: Float? = null,
        fromY: Float? = null,
        toX: Float? = null,
        toY: Float? = null,
        durationMs: Long? = null,
        packageName: String? = null
    ): Boolean {
        val deferred = CompletableDeferred<Boolean>()
        fun recordIfConfigured() {
            if (fromX != null && fromY != null && toX != null && toY != null && durationMs != null) {
                DemonstrationRecorder.recordGesture(fromX, fromY, toX, toY, durationMs, packageName)
            }
        }
        dispatchGesture(gesture, object : GestureResultCallback() {
            override fun onCompleted(gestureDescription: GestureDescription?) {
                recordIfConfigured()
                deferred.complete(true)
            }
            override fun onCancelled(gestureDescription: GestureDescription?) {
                recordIfConfigured()
                deferred.complete(false)
            }
        }, null)
        return deferred.await()
    }

    fun launchApp(pkg: String): ActionResult {
        return try {
            val intent = packageManager.getLaunchIntentForPackage(pkg)
                ?: return ActionResult.Fail("app_not_found", "应用未安装或不可启动: $pkg")
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(intent)
            ActionResult.Ok(mapOf("package" to pkg))
        } catch (e: Exception) {
            ActionResult.Fail("launch_failed", e.message ?: "Failed to launch app")
        }
    }

    fun performGlobalActionSafe(action: Int, name: String): ActionResult {
        return if (performGlobalAction(action)) ActionResult.Ok(emptyMap())
        else ActionResult.Fail("action_failed", "Global action $name failed")
    }

    suspend fun waitForNode(selector: Selector, timeoutMs: Long): ActionResult {
        fun matches(): Boolean {
            val found = findMatchingNodes(selector)
            found.forEach { it.recycle() }
            return found.isNotEmpty()
        }
        val (matched, elapsedMs) = WaitUiWatcher.waitFor(
            timeoutMs = timeoutMs,
            nowMs = { SystemClock.elapsedRealtime() },
            eventVersion = { uiEvents.value },
            events = uiEvents,
            check = ::matches
        )
        return ActionResult.Ok(mapOf("matched" to matched, "elapsedMs" to elapsedMs))
    }

    /** UI 树序列化节点预算：防止深层页面节点数指数爆炸导致主线程 Binder 阻塞/进程 D 状态死锁。 */
    private class NodeBudget(val limit: Int) {
        var count = 0
        var exhausted = false
    }

    fun getUiTree(maxDepth: Int, compact: Boolean): ActionResult {
        val roots = rootCandidates()
        if (roots.isEmpty()) return ActionResult.Fail("permission_lost", "No accessibility window; accessibility may be restricted")
        // 硬上限：默认 600 节点，深度上限 20，兼容复杂列表页（如新浪邮箱收件箱）
        // 且与 SkillReplayPrecheck 的页面签名遍历保持一致。
        val budget = NodeBudget(600)
        val depthLimit = maxDepth.coerceIn(1, 20)
        // 单窗口保持原 root 对象形状；多窗口用合成父节点承载各 root，避免改变既有消费方。
        val tree = if (roots.size == 1) {
            serializeNode(roots[0], 0, depthLimit, compact, budget)
        } else {
            JSONObject().apply {
                put("class", "#multi_window")
                val children = JSONArray()
                roots.forEach { child -> children.put(serializeNode(child, 0, depthLimit, compact, budget)) }
                put("children", children)
            }
        }
        // 顶层补 packageName：compact UI 树不输出每个节点的 package，C2 硬闸仍需在
        // observe/get_ui_tree 结果上按包名拦截（微信/支付宝/银行/短信/密码页）。
        val packageName = roots.firstOrNull()?.packageName?.toString().orEmpty()
        return ActionResult.Ok(mapOf(
            "tree" to tree,
            "truncated" to budget.exhausted,
            "nodeCount" to budget.count,
            "packageName" to packageName
        ))
    }

    private fun serializeNode(
        node: AccessibilityNodeInfo,
        depth: Int,
        maxDepth: Int,
        compact: Boolean,
        budget: NodeBudget
    ): JSONObject {
        budget.count++
        if (budget.count > budget.limit) {
            budget.exhausted = true
            return JSONObject().apply { put("class", "#truncated"); put("text", "…") }
        }
        val json = JSONObject().apply {
            put("class", node.className?.toString() ?: "")
            val txt = node.text?.toString() ?: ""
            val desc = node.contentDescription?.toString() ?: ""
            if (!compact || txt.isNotEmpty()) put("text", txt)
            val rid = node.viewIdResourceName ?: ""
            if (!compact || rid.isNotEmpty()) put("resourceId", rid)
            if (!compact || desc.isNotEmpty()) put("description", desc)
            if (!compact) put("package", node.packageName?.toString() ?: "")
            put("clickable", node.isClickable)
            val rect = Rect()
            node.getBoundsInScreen(rect)
            put("bounds", JSONArray(listOf(rect.left, rect.top, rect.right, rect.bottom)))
        }
        if (depth < maxDepth && !budget.exhausted) {
            val children = JSONArray()
            for (i in 0 until node.childCount) {
                if (budget.exhausted) break
                val child = node.getChild(i) ?: continue
                children.put(serializeNode(child, depth + 1, maxDepth, compact, budget))
            }
            if (children.length() > 0) json.put("children", children)
        }
        return json
    }

    @TargetApi(Build.VERSION_CODES.R)
    suspend fun takeScreenshot(maxWidth: Int, format: String, instructionId: String): ActionResult {
        // Path D: API 29 无 AccessibilityService.takeScreenshot，改走 MediaProjection。
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            val ctx = PowerManagerHolder.context ?: return ActionResult.Fail(
                "screenshot_unavailable", "截图服务尚未就绪"
            )
            if (!ScreenCaptureManager.isAuthorized()) {
                return ActionResult.Fail(
                    "screenshot_permission_required",
                    "需要授权屏幕截图：打开 DSH Mobile Agent → 顶部「提升后台稳定性」清单 → " +
                        "「屏幕截图授权」完成一次授权（本机系统较旧，需授权一次）"
                )
            }
            val cap = ScreenCaptureManager.capture(ctx, maxWidth, format)
                ?: return ActionResult.Fail("screenshot_failed", "MediaProjection 截图失败")
            return ActionResult.Ok(mapOf(
                "instructionId" to instructionId,
                "imageBytes" to cap.bytes,
                "width" to cap.width,
                "height" to cap.height,
                "format" to cap.format
            ))
        }
        val deferred = CompletableDeferred<Bitmap?>()
        try {
            // AccessibilityService.takeScreenshot(displayId, executor, callback) — API 30+
            takeScreenshot(
                Display.DEFAULT_DISPLAY,
                ExecutorsHolder.mainExecutor,
                object : AccessibilityService.TakeScreenshotCallback {
                    override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
                        try {
                            val buffer = result.hardwareBuffer
                            val bitmap = Bitmap.wrapHardwareBuffer(buffer, result.colorSpace)
                            if (bitmap != null) {
                                val copy = bitmap.copy(Bitmap.Config.ARGB_8888, false)
                                buffer.close()
                                deferred.complete(copy)
                            } else {
                                buffer.close()
                                deferred.complete(null)
                            }
                        } catch (e: Exception) {
                            Log.w(TAG, "takeScreenshot decode failed: ${e.message}")
                            deferred.complete(null)
                        }
                    }
                    override fun onFailure(errorCode: Int) {
                        Log.w(TAG, "takeScreenshot failed: errorCode=$errorCode")
                        deferred.complete(null)
                    }
                }
            )
        } catch (e: Exception) {
            return ActionResult.Fail("screenshot_unsupported", e.message ?: "Screenshot not supported")
        }
        val bitmap = deferred.await() ?: return ActionResult.Fail("screenshot_failed", "Screenshot returned null")
        val scaled = if (bitmap.width > maxWidth) {
            val ratio = maxWidth.toFloat() / bitmap.width
            Bitmap.createScaledBitmap(bitmap, maxWidth, (bitmap.height * ratio).toInt(), true)
        } else bitmap
        val compressFormat = if (format.uppercase() == "PNG") Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG
        val stream = ByteArrayOutputStream()
        scaled.compress(compressFormat, 85, stream)
        return ActionResult.Ok(mapOf(
            "instructionId" to instructionId,
            "imageBytes" to stream.toByteArray(),
            "width" to scaled.width,
            "height" to scaled.height,
            "format" to compressFormat.name
        ))
    }
}

object ExecutorsHolder {
    val mainExecutor: java.util.concurrent.Executor = Executors.newSingleThreadExecutor()
}
