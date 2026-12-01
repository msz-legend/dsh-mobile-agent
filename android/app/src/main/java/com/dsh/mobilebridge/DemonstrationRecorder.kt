// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge

/**
 * DemonstrationRecorder — 手机端录制式示范（D4 + C4 + C2）。
 *
 * 用户手动操作手机时，无障碍服务把观察到的事件喂给 onEvent()；录制期间只记录
 * "用户实际做了什么"（点击/输入/滑动），转成可复用 step（cap+args+selector），不执行任何动作。
 * C2 敏感包名/页面文本不采集（保守），密码字段不采集。录制结果通过 record_stop 返回，
 * 交给 PC 端 phone_learn record 生成候选配方（须 VerifyLoop 验证才转 verified）。
 *
 * 纯 Kotlin 数据模型，AccessibilityEvent → RecordedEvent 的映射在 service 层做，便于 JVM 单测。
 */

// 与 android.view.accessibility.AccessibilityEvent 的类型常量对齐（避免单测依赖 android.jar stub）。
const val TYPE_VIEW_CLICKED: Int = 1
const val TYPE_TEXT_CHANGED: Int = 16
/** 手势示范标记（非 AccessibilityEvent 类型），由 AccessibilityService 手势回调直接喂入。 */
const val TYPE_GESTURE: Int = 32

data class RecordedEvent(
    val eventType: Int,
    val className: String?,
    val resourceId: String?,
    val text: String?,
    val packageName: String?,
)

object DemonstrationRecorder {
    private const val TAG = "DemonstrationRecorder"
    private const val MAX_EVENTS = 200

    @Volatile private var recording = false
    private val steps = mutableListOf<Map<String, Any?>>()

    // C2：敏感包名/关键词（与 PC blocklist-guard 同口径，保守；不采集到配方）。
    private val BLOCKED_PACKAGE_PARTS = listOf("tencent.mm", "alipay", "unionpay", "contacts", "mms", "messaging", "password", "bank", "pay")
    private val BLOCKED_TEXT_KEYWORDS = listOf("密码", "password", "验证码", "otp", "银行卡", "转账", "支付", "verification code", "登录", "login")

    fun isRecording(): Boolean = recording

    fun start() {
        synchronized(this) {
            steps.clear()
            recording = true
        }
    }

    fun stop(): List<Map<String, Any?>> = synchronized(this) {
        recording = false
        val out = steps.toList()
        steps.clear()
        out
    }

    fun reset() {
        synchronized(this) {
            recording = false
            steps.clear()
        }
    }

    /** 无障碍事件入口：录制中且非 C2 敏感才转成 step。 */
    fun onEvent(e: RecordedEvent) {
        synchronized(this) {
            if (!recording || steps.size >= MAX_EVENTS) return
            if (isSensitive(e)) return
            val step = when (e.eventType) {
                TYPE_VIEW_CLICKED -> clickStep(e)
                TYPE_TEXT_CHANGED -> textStep(e)
                else -> null
            }
            if (step != null) steps.add(step)
        }
    }

    /** 手势入口：录制中且非 C2 敏感包才记录 swipe step。坐标手势无文本，空包名允许。 */
    fun recordGesture(
        fromX: Float,
        fromY: Float,
        toX: Float,
        toY: Float,
        durationMs: Long,
        packageName: String? = null
    ) {
        synchronized(this) {
            if (!recording || steps.size >= MAX_EVENTS) return
            if (isSensitive(RecordedEvent(TYPE_GESTURE, null, null, null, packageName))) return
            steps.add(mapOf(
                "cap" to "swipe",
                "args" to mapOf(
                    "fromX" to fromX,
                    "fromY" to fromY,
                    "toX" to toX,
                    "toY" to toY,
                    "durationMs" to durationMs
                )
            ))
        }
    }

    private fun isSensitive(e: RecordedEvent): Boolean {
        val pkg = (e.packageName ?: "").lowercase()
        if (BLOCKED_PACKAGE_PARTS.any { pkg.contains(it) }) return true
        val text = (e.text ?: "").lowercase()
        if (BLOCKED_TEXT_KEYWORDS.any { text.contains(it.lowercase()) }) return true
        // 密码输入框即使 package 正常也不采集
        val rid = (e.resourceId ?: "").lowercase()
        if (rid.contains("password") || rid.contains("passwd") || rid.contains("pwd")) return true
        return false
    }

    private fun clickStep(e: RecordedEvent): Map<String, Any?>? {
        val selector = buildSelector(e) ?: return null
        return mapOf("cap" to "tap", "args" to mapOf("selector" to selector))
    }

    private fun textStep(e: RecordedEvent): Map<String, Any?>? {
        val text = e.text
        if (text.isNullOrEmpty()) return null
        val selector = buildSelector(e)
        val args = mutableMapOf<String, Any?>("text" to text)
        if (selector != null) args["selector"] = selector
        return mapOf("cap" to "input_text", "args" to args)
    }

    private fun buildSelector(e: RecordedEvent): Map<String, Any?>? {
        if (!e.resourceId.isNullOrEmpty()) return mapOf("by" to "resourceId", "value" to e.resourceId)
        if (!e.text.isNullOrEmpty()) return mapOf("by" to "text", "value" to e.text)
        if (!e.className.isNullOrEmpty()) return mapOf("by" to "class", "value" to e.className)
        return null
    }
}
