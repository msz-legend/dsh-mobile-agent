// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

import android.accessibilityservice.AccessibilityService
import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.util.Log
import android.view.Display
import com.dsh.mobilebridge.capabilities.CapabilityCatalog
import com.dsh.mobilebridge.capabilities.CapResult
import com.dsh.mobilebridge.capabilities.ExecContext
import com.dsh.mobilebridge.capabilities.PlanJsonAdapter
import com.dsh.mobilebridge.capabilities.PlanResult
import com.dsh.mobilebridge.capabilities.PlanRouter
import com.dsh.mobilebridge.capabilities.actions.CollectListCapability
import com.dsh.mobilebridge.capabilities.actions.ObserveCapability
import com.dsh.mobilebridge.control.ActionResult
import com.dsh.mobilebridge.control.InstructionFrame
import com.dsh.mobilebridge.control.Selector
import com.dsh.mobilebridge.shelldaemon.ShellDaemonException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.util.concurrent.atomic.AtomicReference

/** Interface as defined in docs/design/TECH-DESIGN.md §8.3 */
interface InstructionExecutor {
    suspend fun run(frame: InstructionFrame): ActionResult
}

/**
 * Minimal forbidden set (2026-11-28 user decision, supersedes §5.3 18-item blacklist).
 * C3 禁止集（彻底禁止执行，不进审批；学习/配方/模型不得覆盖）：
 * 删除数据 / 转账支付经济往来 / 关机 / 解锁 / 还原系统 / 移除锁屏 / 设备管理器劫持 / 授予权限。
 * 其余动作仍必须逐次人工审批（PC 侧），本端为第二层硬拦截，与 PC 侧 HIGH_RISK_ACTIONS 对齐。
 */
object ActionBlacklist {
    // 放开应用包限制：允许模拟点击启动任意已安装 App（设置/拨号/短信/微信/日历等）。
    // 仅保留空包校验，避免无目标的 launch_app。
    private val BLOCKED_ACTIONS = setOf(
        // 解锁 / 绕过屏幕锁
        "unlock_screen", "remove_screen_lock", "disable_screen_lock",
        // 逃避追踪 / 关机 / 还原系统 / 删除数据
        "shutdown", "power_off", "factory_reset", "wipe_data",
        "delete_data", "delete_files", "delete_contact", "delete_photos", "format",
        // 转账 / 支付 / 经济往来
        "pay", "payment", "transfer", "send_money", "purchase", "recharge",
        // 设备级控制权劫持
        "device_admin", "grant_permission"
    )

    fun isBlocked(action: String, payload: JSONObject): Boolean {
        if (action in BLOCKED_ACTIONS) return true
        if (action == "launch_app") {
            // android.jar stub 在 unitTests.isReturnDefaultValues=true 下 optString 返回 null，需判空。
            val pkg = payload.optString("package", "") as String?
            if (pkg.isNullOrEmpty()) return true
        }
        return false
    }
}

/** Actions whose image travels as a 0x01 binary frame, not as result JSON. */
private val SCREENSHOT_ACTIONS = setOf("screenshot", "observe")

/**
 * Prepare a JSONObject for the result's data field.
 * Handles nested structures (e.g. UI tree, input_text.focusedNode) and strips
 * the base64 image payload from screenshot/observe results (sent as binary frame instead).
 */
fun prepareResultData(action: String, result: ActionResult): JSONObject? {
    if (result !is ActionResult.Ok) return null
    val data = JSONObject()
    // 截图：PC 端 control-plane 依赖此标记延迟 resolve，等待随后的 0x01 二进制帧合并图像。
    // 若缺失，PC 会在 result 分支立即 resolve，二进制帧到达时 pending 已删除 → 图像丢失。
    if (action in SCREENSHOT_ACTIONS) data.put("screenshotFollows", true)
    result.data.forEach { (key, value) ->
        if (action in SCREENSHOT_ACTIONS && (key == "imageBase64" || key == "imageBytes")) return@forEach
        when (value) {
            null -> data.put(key, JSONObject.NULL)
            is Map<*, *> -> data.put(key, JSONObject(value))
            is List<*> -> data.put(key, JSONArray(value))
            is JSONObject -> data.put(key, value)
            is JSONArray -> data.put(key, value)
            is Number -> data.put(key, value)
            is Boolean -> data.put(key, value)
            is String -> data.put(key, value)
            else -> data.put(key, value.toString())
        }
    }
    return data
}

/**
 * Executes instructions by mapping actions to AccessibilityService calls.
 * All side-effecting actions (tap/input/swipe/launch_app) are never retried by
 * the phone; the PC side controls retry policy (§2.4).
 */
class AccessibilityInstructionExecutor(
    private val serviceRef: AtomicReference<AccessibilityServiceImpl?>
) : InstructionExecutor {

    companion object {
        private const val TAG = "InstructionExecutor"
    }

    override suspend fun run(frame: InstructionFrame): ActionResult = withContext(Dispatchers.IO) {
        val svc = serviceRef.get()

        try {
            // P2-5：所有 action 先过黑名单（高危动作名 + 未知包名），再进入具体执行。
            if (ActionBlacklist.isBlocked(frame.action, frame.payload)) {
                return@withContext ActionResult.Fail("action_blocked", "高危 action 被安全策略拦截: ${frame.action}")
            }
            // 任务 10 迁移适配层（CapabilityMapping 恒等映射，17 action ↔ 17 capability id）：
            // run_plan 已在 executePlan 内走 Registry/PlanRouter；16 个单动作仍走下面的薄 handler，
            // 二者行为一致并共享黑名单/执行语义。旧 handler 保留兼容，待真机 E2E 全绿后按计划退休
            // （见 docs/qa/CAPABILITY-ARCH-E2E-REPORT.md）。
            when (frame.action) {
                "tap" -> executeTap(svc, frame.payload)
                "input_text" -> executeInputText(svc, frame.payload)
                "swipe" -> executeSwipe(svc, frame.payload)
                "launch_app" -> executeLaunchApp(svc, frame.payload)
                "back" -> executeGlobalAction(svc, AccessibilityService.GLOBAL_ACTION_BACK, "back")
                "home" -> executeGlobalAction(svc, AccessibilityService.GLOBAL_ACTION_HOME, "home")
                "recents" -> executeGlobalAction(svc, AccessibilityService.GLOBAL_ACTION_RECENTS, "recents")
                "wait_ui" -> executeWaitUi(svc, frame.payload)
                "get_ui_tree" -> executeGetUiTree(svc, frame.payload)
                "screenshot" -> executeScreenshot(svc, frame.payload, frame.instructionId)
                "observe" -> executeObserve(svc, frame.payload, frame.instructionId)
                "get_state" -> executeGetState(svc)
                "set_brightness" -> executeSetBrightness(frame.payload)
                "set_volume" -> executeSetVolume(frame.payload)
                "make_call" -> executeMakeCall(frame.payload)
                "send_sms" -> executeSendSms(frame.payload)
                "collect_list" -> executeCollectList(svc, frame.payload)
                "show_notification" -> executeShowNotification(frame.payload, frame.sessionId)
                "run_plan" -> executePlan(svc, frame.payload)
                // A3：PC 经 WS 下发的守护调用，App 只做转发（守护由 PC 经 ADB 拉起，见 docs/shadow-auto/）。
                "shell_rpc" -> executeShellRpc(frame.payload)
                "record_start" -> {
                    DemonstrationRecorder.start()
                    ActionResult.Ok(mapOf("recording" to true))
                }
                "record_stop" -> {
                    val steps = DemonstrationRecorder.stop()
                    ActionResult.Ok(mapOf("recording" to false, "steps" to steps, "count" to steps.size))
                }
                else -> ActionResult.Fail("unsupported_action", "不支持的 action: ${frame.action}")
            }
        } catch (e: Exception) {
            Log.e(TAG, "Execution failed for ${frame.action}", e)
            ActionResult.Fail("execution_error", e.message ?: "Unknown error")
        }
    }

    /**
     * 守护转发（A3）。payload: { method: string, params?: object|array|string }
     *
     * 结果放进 data.result，保持守护返回的 JSON 结构（对象/数组/标量都按 JSON 原样透传），
     * 这样 PC 侧不必为每个守护方法再定义一套 schema。链路失败（daemon_unavailable）与
     * 守护的结构化错误都转 ActionResult.Fail，交给 PC 现有重试策略处理。
     */
    private fun executeShellRpc(payload: JSONObject): ActionResult {
        val method = payload.optString("method", "").trim()
        if (method.isEmpty()) return ActionResult.Fail("invalid_params", "shell_rpc 需要 method")
        val paramsJson = when (val raw = payload.opt("params")) {
            null, JSONObject.NULL -> null
            is JSONObject -> raw.toString()
            is JSONArray -> raw.toString()
            is String -> raw.ifBlank { null }
            else -> raw.toString()
        }
        // S1：PC 侧下发的守护握手 token；为空表示匿名守护，透传给桥接层。
        // "@local" 表示「用 App 自启守护时保存的 token」——那种模式下 PC 并不持有 token。
        val authToken = payload.optString("authToken", "").trim().ifEmpty { null }
        return try {
            val text = ShellDaemonBridge.call(method, paramsJson, authToken)
            val value = runCatching { JSONTokener(text).nextValue() }.getOrNull() ?: text
            ActionResult.Ok(mapOf("result" to value))
        } catch (e: ShellDaemonException) {
            Log.w(TAG, "shell_rpc " + method + " failed: " + e.name, e)
            ActionResult.Fail(e.name, e.message ?: e.name)
        }
    }
    /**
     * 声明式计划执行（spec §5/任务 7）：把 payload.plan 交给本地 PlanRouter，
     * 由它按 CapabilityRegistry 再校验并执行每一步。审批已在 PC 侧按风险分级完成，
     * 手机侧只做 precheck/execute/fallback，绝不自行放宽审批。
     */
    private suspend fun executePlan(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        // Two wire shapes, both valid:
        //  (a) PC plan-runner pre-groups the plan and sends one group directly as
        //      { planId, groupIndex, risk, steps, on_failure } — the group IS the plan.
        //  (b) A full plan wrapped as { plan: { steps, on_failure, max_steps } }.
        // Accept either so graded-approval groups execute without a nested wrapper.
        val planObj = payload.optJSONObject("plan") ?: payload
        if (payload.has("verification")) {
            when (val verified = SkillReplayPrecheck.verify(svc, payload.optJSONObject("verification"))) {
                is ActionResult.Ok -> Unit
                is ActionResult.Fail -> return verified
            }
        }
        val profileCtx = svc ?: PowerManagerHolder.context
        val profile = if (profileCtx != null) runCatching {
            com.dsh.mobilebridge.capabilities.ProfilePersistence.load(profileCtx)
        }.getOrNull() else null
        val ctx = ExecContext(
            androidContext = svc,
            service = svc,
            deviceSdk = Build.VERSION.SDK_INT,
            profile = profile
        )
        val model = PlanJsonAdapter.fromJson(planObj)
        return when (val result = PlanRouter(CapabilityCatalog.create()).run(model, ctx)) {
            is PlanResult.Ok -> ActionResult.Ok(mapOf(
                "steps" to result.results.size,
                "results" to result.results.map { r ->
                    when (r) {
                        is com.dsh.mobilebridge.capabilities.CapResult.Ok -> mapOf("status" to "ok", "data" to r.data)
                        is com.dsh.mobilebridge.capabilities.CapResult.Fail -> mapOf("status" to "error", "code" to r.code, "message" to r.message)
                    }
                }
            ))
            is PlanResult.Fail -> ActionResult.Fail(result.code, result.message)
        }
    }

    private fun checkService(svc: AccessibilityServiceImpl?): ActionResult.Fail? {
        if (svc == null) return ActionResult.Fail("permission_lost", "无障碍服务未连接")
        if (!svc.isServiceConnected()) return ActionResult.Fail("permission_lost", "无障碍服务已关闭")
        return null
    }

    private suspend fun executeTap(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        val selector = parseSelector(payload.optJSONObject("selector"))
        val hasX = payload.has("x")
        val hasY = payload.has("y")
        val x = if (hasX) payload.getDouble("x").toFloat() else 0f
        val y = if (hasY) payload.getDouble("y").toFloat() else 0f
        return s.tap(selector, if (hasX && hasY) x else null, if (hasX && hasY) y else null)
    }

    private suspend fun executeInputText(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        val text = payload.optString("text", "")
        if (text.isEmpty()) return ActionResult.Fail("invalid_payload", "text is required")
        return s.inputText(text, parseSelector(payload.optJSONObject("selector")))
    }

    private suspend fun executeSwipe(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        val fromX = payload.optDouble("fromX", Double.NaN).toFloat()
        val fromY = payload.optDouble("fromY", Double.NaN).toFloat()
        val toX = payload.optDouble("toX", Double.NaN).toFloat()
        val toY = payload.optDouble("toY", Double.NaN).toFloat()
        val durationMs = payload.optLong("durationMs", 300L)
        if (fromX.isNaN() || fromY.isNaN() || toX.isNaN() || toY.isNaN()) {
            return ActionResult.Fail("invalid_payload", "swipe requires fromX/fromY/toX/toY")
        }
        return s.swipe(fromX, fromY, toX, toY, durationMs)
    }

    private suspend fun executeLaunchApp(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        val pkg = payload.optString("package", "")
        if (pkg.isEmpty()) return ActionResult.Fail("invalid_payload", "package is required")
        if (ActionBlacklist.isBlocked("launch_app", payload)) {
            return ActionResult.Fail("action_blocked", "高危 action 被安全策略拦截: launch_app $pkg")
        }
        return s.launchApp(pkg)
    }

    private suspend fun executeGlobalAction(
        svc: AccessibilityServiceImpl?,
        action: Int,
        name: String
    ): ActionResult {
        checkService(svc)?.let { return it }
        return svc!!.performGlobalActionSafe(action, name)
    }

    private suspend fun executeWaitUi(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        val selector = parseSelector(payload.optJSONObject("selector"))
            ?: return ActionResult.Fail("invalid_payload", "selector is required")
        val timeoutMs = payload.optLong("timeoutMs", 5000L)
        return s.waitForNode(selector, timeoutMs)
    }

    private suspend fun executeGetUiTree(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        return s.getUiTree(payload.optInt("maxDepth", 20), payload.optBoolean("compact", true))
    }

    private suspend fun executeScreenshot(
        svc: AccessibilityServiceImpl?,
        payload: JSONObject,
        instructionId: String
    ): ActionResult {
        checkService(svc)?.let { return it }
        val s = svc!!
        return s.takeScreenshot(payload.optInt("maxWidth", 1080), payload.optString("format", "JPEG"), instructionId)
    }

    /**
     * observe = get_ui_tree + screenshot in one capability call. The Capability
     * interface has no instructionId, so inject the real frame id into a copied
     * payload; the binary frame is keyed by the same id (see prepareResultData).
     */
    private suspend fun executeObserve(
        svc: AccessibilityServiceImpl?,
        payload: JSONObject,
        instructionId: String
    ): ActionResult {
        checkService(svc)?.let { return it }
        val args = JSONObject()
        payload.keys().forEach { key -> args.put(key, payload.get(key)) }
        args.put("instructionId", instructionId)
        return when (val res = ObserveCapability().execute(
            args,
            ExecContext(service = svc, deviceSdk = Build.VERSION.SDK_INT)
        )) {
            is CapResult.Ok -> ActionResult.Ok(res.data)
            is CapResult.Fail -> ActionResult.Fail(res.code, res.message)
        }
    }

    private suspend fun executeGetState(svc: AccessibilityServiceImpl?): ActionResult {
        val accessibilityOn = svc != null && svc.isServiceConnected()
        val canScreenshot = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && accessibilityOn
        val screenState = PowerManagerHolder.screenState()
        return ActionResult.Ok(mapOf(
            "accessibilityOn" to accessibilityOn,
            "canScreenshot" to canScreenshot,
            "screenOn" to (screenState == "on"),
            "screenState" to screenState,
            // shadow 交还闭环的按需快照通道：事件流之外，上层可在敏感动作前拉一次最新锁屏态。
            "locked" to PowerManagerHolder.isKeyguardLocked(),
            "secure" to PowerManagerHolder.isKeyguardSecureNow()
        ))
    }

    /** 屏幕亮度：写入系统亮度（0-255）。需要 WRITE_SETTINGS，缺失时给出明确错误让上层留 TODO。 */
    private fun executeSetBrightness(payload: JSONObject): ActionResult {
        val ctx = PowerManagerHolder.context ?: return ActionResult.Fail("permission_lost", "应用上下文不可用")
        val level = payload.optInt("level", -1)
        if (level !in 0..255) return ActionResult.Fail("invalid_payload", "level 必须是 0-255")
        return try {
            if (!android.provider.Settings.System.canWrite(ctx)) {
                return ActionResult.Fail(
                    "write_settings_denied",
                    "修改系统亮度需要「修改系统设置」权限；请在系统设置中为本应用开启后重试"
                )
            }
            android.provider.Settings.System.putInt(
                ctx.contentResolver,
                android.provider.Settings.System.SCREEN_BRIGHTNESS,
                level
            )
            ActionResult.Ok(mapOf("level" to level, "applied" to true))
        } catch (e: Exception) {
            ActionResult.Fail("execution_error", e.message ?: "设置亮度失败")
        }
    }

    /** 音量：通过 AudioManager 调整指定流，无需特殊权限。 */
    private fun executeSetVolume(payload: JSONObject): ActionResult {
        val ctx = PowerManagerHolder.context ?: return ActionResult.Fail("permission_lost", "应用上下文不可用")
        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? android.media.AudioManager
            ?: return ActionResult.Fail("unsupported_action", "AudioManager 不可用")
        val streamName = payload.optString("stream", "music")
        val stream = when (streamName) {
            "ring" -> android.media.AudioManager.STREAM_RING
            "alarm" -> android.media.AudioManager.STREAM_ALARM
            "notification" -> android.media.AudioManager.STREAM_NOTIFICATION
            "call" -> android.media.AudioManager.STREAM_VOICE_CALL
            else -> android.media.AudioManager.STREAM_MUSIC
        }
        val percent = payload.optInt("level", -1)
        if (percent !in 0..100) return ActionResult.Fail("invalid_payload", "level 必须是 0-100")
        return try {
            val max = am.getStreamMaxVolume(stream)
            val target = (max * percent / 100f).toInt().coerceIn(0, max)
            @Suppress("DEPRECATION")
            am.setStreamVolume(stream, target, 0)
            ActionResult.Ok(mapOf("stream" to streamName, "percent" to percent, "index" to target, "applied" to true))
        } catch (e: Exception) {
            ActionResult.Fail("execution_error", e.message ?: "设置音量失败")
        }
    }

    /** 拨号：用 ACTION_DIAL 打开系统拨号盘并预填号码（无需 CALL_PHONE 权限，不自动拨出）。 */
    private fun executeMakeCall(payload: JSONObject): ActionResult {
        val ctx = PowerManagerHolder.context ?: return ActionResult.Fail("permission_lost", "应用上下文不可用")
        val number = payload.optString("number", "")
        if (number.isBlank()) return ActionResult.Fail("invalid_payload", "number is required")
        return try {
            val intent = android.content.Intent(android.content.Intent.ACTION_DIAL, android.net.Uri.parse("tel:$number"))
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
            ActionResult.Ok(mapOf("number" to number, "dialerOpened" to true))
        } catch (e: Exception) {
            ActionResult.Fail("execution_error", e.message ?: "打开拨号盘失败")
        }
    }

    /** 短信：用 ACTION_SENDTO 打开系统短信应用并预填号码/正文（无需 SEND_SMS 权限，不自动发送）。 */
    private fun executeSendSms(payload: JSONObject): ActionResult {
        val ctx = PowerManagerHolder.context ?: return ActionResult.Fail("permission_lost", "应用上下文不可用")
        val number = payload.optString("number", "")
        val message = payload.optString("message", "")
        if (number.isBlank()) return ActionResult.Fail("invalid_payload", "number is required")
        return try {
            val intent = android.content.Intent(android.content.Intent.ACTION_SENDTO, android.net.Uri.parse("smsto:$number"))
            intent.putExtra("sms_body", message)
            intent.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            ctx.startActivity(intent)
            ActionResult.Ok(mapOf("number" to number, "composerOpened" to true))
        } catch (e: Exception) {
            ActionResult.Fail("execution_error", e.message ?: "打开短信应用失败")
        }
    }

    /**
     * 手机端提醒：在通知栏弹一条独立通知（区别于保活常驻通知）。
     * 独立于无障碍服务，仅需应用 Context；校验失败/系统拒绝均返回 Fail 给上层。
     */
    private fun executeShowNotification(payload: JSONObject, sessionId: String?): ActionResult {
        val ctx = PowerManagerHolder.context ?: return ActionResult.Fail("permission_lost", "应用上下文不可用")
        // stub 下 optString 可能返回 null，用 opt 拿原始对象交给纯函数归一化。
        // PC schema 字段名是 notificationId，同时兼容 id 简写。
        val rawId = payload.opt("notificationId") ?: payload.opt("id")
        val parsed = NotificationHelper.parse(
            payload.opt("title"),
            payload.opt("message"),
            rawId,
            payload.opt("ongoing")
        )
        val spec = when (parsed) {
            is NotificationHelper.ParseResult.Fail ->
                return ActionResult.Fail(parsed.code, parsed.message)
            is NotificationHelper.ParseResult.Ok -> parsed.spec
        }
        return try {
            val open = PhoneNotify.contentIntent(ctx, spec.id, sessionId)
            if (!NotificationHelper.show(ctx, spec, open)) {
                ActionResult.Fail("notification_failed", "系统通知不可用，请检查通知权限是否被关闭")
            } else {
                ActionResult.Ok(mapOf("shown" to true, "id" to spec.id, "title" to spec.title))
            }
        } catch (e: Exception) {
            ActionResult.Fail("execution_error", e.message ?: "发送提醒失败")
        }
    }

    private suspend fun executeCollectList(svc: AccessibilityServiceImpl?, payload: JSONObject): ActionResult {
        val profileCtx = svc ?: PowerManagerHolder.context
        val profile = if (profileCtx != null) runCatching {
            com.dsh.mobilebridge.capabilities.ProfilePersistence.load(profileCtx)
        }.getOrNull() else null
        val ctx = ExecContext(
            androidContext = svc,
            service = svc,
            deviceSdk = Build.VERSION.SDK_INT,
            profile = profile,
        )
        return when (val result = CollectListCapability().execute(payload, ctx)) {
            is CapResult.Ok -> ActionResult.Ok(result.data)
            is CapResult.Fail -> ActionResult.Fail(result.code, result.message)
        }
    }

    private fun parseSelector(json: JSONObject?): Selector? {
        if (json == null) return null
        val by = json.optString("by", "")
        val value = json.optString("value", "")
        if (by.isEmpty() || value.isEmpty()) return null
        val matchIndex = if (json.has("matchIndex")) json.optInt("matchIndex", 0) else null
        return Selector(by, value, matchIndex)
    }
}

/** Holds the app Context for get_state polling. */
object PowerManagerHolder {
    @Volatile var context: Context? = null

    fun isScreenOn(): Boolean {
        val pm = context?.getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager
        return pm?.isInteractive ?: true
    }

    /** 钥匙屏当前是否显示（含无密码滑动锁）。无上下文/服务缺失按未锁处理，与 isScreenOn 的宽松兜底一致。 */
    fun isKeyguardLocked(): Boolean {
        val km = context?.getSystemService(Context.KEYGUARD_SERVICE) as? android.app.KeyguardManager
        return km?.isKeyguardLocked ?: false
    }

    /**
     * 「安全锁屏」：当前锁屏 **且** 解锁需要身份认证（PIN/密码/指纹）。
     * isKeyguardSecure 单独用会误报——用户已解锁时它仍为 true（只说明设备设了锁屏凭证），
     * 交还语义要的是「此刻注入会被锁屏挡住且挡的是认证」，所以与 isKeyguardLocked 取与。
     */
    fun isKeyguardSecureNow(): Boolean {
        val km = context?.getSystemService(Context.KEYGUARD_SERVICE) as? android.app.KeyguardManager
            ?: return false
        return km.isKeyguardLocked && km.isKeyguardSecure
    }

    /**
     * 真实屏幕状态：isInteractive 不等于屏幕点亮（官方 PowerManager 文档明确说明），
     * 这里按官方建议用 Display.getState()。无上下文时返回 unknown，不猜。
     */
    fun screenState(): String {
        val ctx = context ?: return "unknown"
        val dm = ctx.getSystemService(Context.DISPLAY_SERVICE) as? DisplayManager ?: return "unknown"
        val display = dm.getDisplay(Display.DEFAULT_DISPLAY) ?: return "unknown"
        return when (display.state) {
            Display.STATE_ON -> "on"
            Display.STATE_OFF -> "off"
            // Display.STATE_DOZING = 4（AOSP Display.java）；该常量在部分编译配置下不可直接引用。
            4 -> "dozing"
            else -> "unknown"
        }
    }
}
