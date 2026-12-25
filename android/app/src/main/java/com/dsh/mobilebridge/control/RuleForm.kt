// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONObject

/**
 * 手机端规则编辑表单的纯逻辑：从表单草稿构造规则 JSON、把规则读回草稿、生成列表摘要与错误文案。
 *
 * 规则真正的合法性判定仍在 PC 侧 rules-store.validateRule（C3 动作拦截、make_call/send_sms 禁写等），
 * 这里只做表单能确定拦截的输入校验（时间格式、必填文本），避免明显错误的请求白跑一趟。
 */
object RuleForm {
    const val TRIGGER_NOTIFICATION = "notification_posted"
    const val TRIGGER_SCHEDULE = "schedule"
    const val TRIGGER_FOREGROUND = "foreground_app"
    const val TRIGGER_SCREEN = "screen_state"
    const val TRIGGER_BATTERY = "battery_state"
    const val TRIGGER_CONNECTIVITY = "connectivity_state"

    const val ACTION_NOTIFY = "notify"
    const val ACTION_AGENT = "agent"
    const val ACTION_MEMORY = "memory"

    const val MODE_SHADOW = "shadow"
    const val MODE_EXECUTE = "execute"

    /** 手机端表单支持的触发事件（顺序即 Spinner 顺序）。 */
    val TRIGGER_EVENTS = listOf(
        TRIGGER_NOTIFICATION,
        TRIGGER_SCHEDULE,
        TRIGGER_FOREGROUND,
        TRIGGER_SCREEN,
        TRIGGER_BATTERY,
        TRIGGER_CONNECTIVITY,
    )

    /** 手机端表单可编辑的动作类型；plan/webhook/skill/workflow 保持只读，仍可在手机启停与改触发。 */
    val ACTION_TYPES = listOf(ACTION_NOTIFY, ACTION_AGENT, ACTION_MEMORY)

    val MODES = listOf(MODE_SHADOW, MODE_EXECUTE)

    private val TIME_RE = Regex("^([01]\\d|2[0-3]):[0-5]\\d$")

    /** 规则编辑草稿：对应手机端表单上的各个输入。 */
    data class Draft(
        val name: String = "",
        val triggerEvent: String = TRIGGER_NOTIFICATION,
        val packageName: String = "",
        val titleContains: String = "",
        val hasContent: Boolean = false,
        val scheduleAt: String = "08:00",
        val actionType: String = ACTION_NOTIFY,
        val actionEditable: Boolean = true,
        val notifyTitle: String = "",
        val notifyBody: String = "",
        val prompt: String = "",
        val memoryText: String = "",
        val mode: String = MODE_SHADOW,
    )

    fun triggerLabel(event: String): String = when (event) {
        TRIGGER_NOTIFICATION -> "收到通知"
        TRIGGER_SCHEDULE -> "每天定时"
        TRIGGER_FOREGROUND -> "切换到前台应用"
        TRIGGER_SCREEN -> "屏幕状态变化"
        TRIGGER_BATTERY -> "电量变化"
        TRIGGER_CONNECTIVITY -> "网络变化"
        else -> event.ifEmpty { "未知触发" }
    }

    fun actionLabel(type: String): String = when (type) {
        ACTION_NOTIFY -> "通知我"
        ACTION_AGENT -> "让模型处理"
        ACTION_MEMORY -> "记入记忆"
        "plan" -> "执行手机步骤"
        "webhook" -> "调用 Webhook"
        "skill" -> "复用技能"
        "workflow" -> "执行工作流"
        else -> type.ifEmpty { "未知动作" }
    }

    fun modeLabel(mode: String): String = if (mode == MODE_EXECUTE) "执行" else "影子"

    fun modeItemLabel(mode: String): String =
        if (mode == MODE_EXECUTE) "执行模式：命中后真的发送通知或调用模型" else "影子模式：只记录命中，不打扰、不执行"

    fun displayName(rule: JSONObject): String =
        rule.optString("name").ifEmpty { rule.optString("id") }

    fun isTimeValid(value: String): Boolean = TIME_RE.matches(value)

    /** 规则当前生效的包名过滤器：优先 trigger.packageName，其次旧的 conditions.packageAllowlist 首个。 */
    fun packageOf(rule: JSONObject?): String {
        if (rule == null) return ""
        val trigger = rule.optJSONObject("trigger")
        val fromTrigger = trigger?.optString("packageName").orEmpty()
        if (fromTrigger.isNotEmpty()) return fromTrigger
        val allow = rule.optJSONObject("conditions")?.optJSONArray("packageAllowlist")
        return if (allow != null && allow.length() > 0) allow.optString(0) else ""
    }

    /** 把规则 JSON 读成草稿（新建传 null）。未知字段不进入草稿，但 build 时会从原规则复制保留。 */
    fun draftOf(rule: JSONObject?): Draft {
        if (rule == null) return Draft()
        val trigger = rule.optJSONObject("trigger") ?: JSONObject()
        val conditions = rule.optJSONObject("conditions") ?: JSONObject()
        val action = rule.optJSONObject("action") ?: JSONObject()
        val event = trigger.optString("event", TRIGGER_NOTIFICATION).ifEmpty { TRIGGER_NOTIFICATION }
        val actionType = action.optString("type", ACTION_NOTIFY).ifEmpty { ACTION_NOTIFY }
        val schedule = trigger.optJSONObject("schedule")
        val scheduleAt = schedule?.optString("at").orEmpty().ifEmpty { "08:00" }
        return Draft(
            name = rule.optString("name").ifEmpty { rule.optString("id") },
            triggerEvent = if (event in TRIGGER_EVENTS) event else TRIGGER_NOTIFICATION,
            packageName = packageOf(rule),
            titleContains = conditions.optString("titleContains"),
            hasContent = conditions.optBoolean("hasContent", false),
            scheduleAt = scheduleAt,
            actionType = actionType,
            actionEditable = actionType in ACTION_TYPES,
            notifyTitle = action.optString("title"),
            notifyBody = action.optString("body"),
            prompt = action.optString("prompt"),
            memoryText = action.optString("text"),
            mode = if (rule.optString("mode", MODE_SHADOW) == MODE_EXECUTE) MODE_EXECUTE else MODE_SHADOW,
        )
    }

    /**
     * 用表单草稿生成待提交的规则 JSON。
     *
     * existing 不为 null 时先复制整条规则，只改表单覆盖的字段：cooldownMs、priority、validFrom/To、
     * systemPrompt、tools、workflow 等高级配置原样保留；手机端不编辑的动作类型（plan 等）整块保留。
     * 新建时不带 id，由 PC 侧生成 phone- 前缀的 id。
     */
    fun build(existing: JSONObject?, draft: Draft): JSONObject {
        val out = if (existing == null) JSONObject() else JSONObject(existing.toString())
        out.put("name", draft.name.trim())
        out.put("mode", if (draft.mode == MODE_EXECUTE) MODE_EXECUTE else MODE_SHADOW)

        val event = if (draft.triggerEvent in TRIGGER_EVENTS) draft.triggerEvent else TRIGGER_NOTIFICATION
        val oldTrigger = existing?.optJSONObject("trigger")
        val pkg = draft.packageName.trim()
        val trigger = JSONObject().put("event", event)
        if (event == TRIGGER_NOTIFICATION || event == TRIGGER_FOREGROUND) {
            if (pkg.isNotEmpty()) trigger.put("packageName", pkg)
            // 通知状态（posted/removed/active）表单不编辑：同事件编辑时保留原值。
            if (event == TRIGGER_NOTIFICATION && oldTrigger?.optString("event") == event) {
                val state = oldTrigger.optString("state")
                if (state.isNotEmpty()) trigger.put("state", state)
            }
        }
        if (event == TRIGGER_SCHEDULE) {
            val schedule = JSONObject().put("at", draft.scheduleAt.trim())
            val missPolicy = oldTrigger?.optJSONObject("schedule")?.optString("missPolicy").orEmpty()
            if (missPolicy.isNotEmpty()) schedule.put("missPolicy", missPolicy)
            trigger.put("schedule", schedule)
        }
        out.put("trigger", trigger)

        val conditions = existing?.optJSONObject("conditions")?.let { JSONObject(it.toString()) } ?: JSONObject()
        if (event == TRIGGER_NOTIFICATION) {
            conditions.put("hasContent", draft.hasContent)
            val title = draft.titleContains.trim()
            if (title.isNotEmpty()) conditions.put("titleContains", title) else conditions.remove("titleContains")
        } else {
            // 通知专属条件换成其他事件后不再合法，移除；match/count/timeWindow 等通用条件保留。
            conditions.remove("hasContent")
            conditions.remove("titleContains")
        }
        // 手机端以 trigger.packageName 表示单包名过滤；包名改动过才清掉旧的 packageAllowlist，
        // 未改动时保留（例如多包 allowlist 规则被原样保存）。
        if (existing == null || pkg != packageOf(existing)) conditions.remove("packageAllowlist")
        out.put("conditions", conditions)

        val oldAction = existing?.optJSONObject("action")
        val oldType = oldAction?.optString("type").orEmpty()
        if (oldAction != null && oldType !in ACTION_TYPES) {
            out.put("action", JSONObject(oldAction.toString()))
        } else {
            val action = if (oldAction != null && oldType == draft.actionType) {
                JSONObject(oldAction.toString())
            } else {
                JSONObject()
            }
            val type = if (draft.actionType in ACTION_TYPES) draft.actionType else ACTION_NOTIFY
            action.put("type", type)
            when (type) {
                ACTION_NOTIFY -> {
                    val title = draft.notifyTitle.trim()
                    if (title.isNotEmpty()) action.put("title", title) else action.remove("title")
                    val body = draft.notifyBody.trim()
                    if (body.isNotEmpty()) action.put("body", body) else action.remove("body")
                }
                ACTION_AGENT -> action.put("prompt", draft.prompt.trim())
                ACTION_MEMORY -> action.put("text", draft.memoryText.trim())
            }
            out.put("action", action)
        }
        return out
    }

    /** 列表摘要：触发条件一行。 */
    fun triggerSummary(rule: JSONObject): String {
        val trigger = rule.optJSONObject("trigger") ?: return ""
        val conditions = rule.optJSONObject("conditions")
        val event = trigger.optString("event")
        val base = when (event) {
            TRIGGER_SCHEDULE -> {
                val schedule = trigger.optJSONObject("schedule")
                val at = schedule?.optString("at").orEmpty()
                if (at.isNotEmpty()) "每天 $at" else {
                    val every = schedule?.optLong("everyMs", 0L) ?: 0L
                    if (every > 0) "每 ${every / 60_000} 分钟" else "定时"
                }
            }
            else -> triggerLabel(event)
        }
        val pkg = trigger.optString("packageName").ifEmpty {
            val allow = conditions?.optJSONArray("packageAllowlist")
            if (allow != null && allow.length() > 0) allow.optString(0) else ""
        }
        val title = conditions?.optString("titleContains").orEmpty()
        val parts = mutableListOf(base)
        if (pkg.isNotEmpty() && event != TRIGGER_SCHEDULE) parts += pkg
        if (title.isNotEmpty()) parts += "标题含 $title"
        return parts.joinToString(" · ")
    }

    /** 列表摘要：动作一行（长指令截断到 36 字）。 */
    fun actionSummary(rule: JSONObject): String {
        val action = rule.optJSONObject("action") ?: return ""
        val type = action.optString("type")
        return when (type) {
            ACTION_NOTIFY -> {
                val title = action.optString("title")
                if (title.isEmpty()) "通知我" else "通知我：$title"
            }
            ACTION_AGENT -> "模型处理：" + shorten(action.optString("prompt"))
            ACTION_MEMORY -> "记入记忆：" + shorten(action.optString("text"))
            else -> actionLabel(type)
        }
    }

    private fun shorten(value: String, max: Int = 36): String {
        val single = value.replace(Regex("\\s+"), " ").trim()
        return if (single.length > max) single.take(max) + "…" else single
    }

    /** PC 侧返回的错误码 → 给用户看的中文说明。 */
    fun errorText(code: String): String = when {
        code.isEmpty() -> "未知错误"
        code.startsWith("blocked-cap:") -> "规则引用了安全策略禁止的动作（$code）"
        code == "invalid-rule-id" -> "规则 ID 不合法"
        code == "invalid-trigger-event" -> "触发事件不合法"
        code == "invalid-schedule" || code == "invalid-schedule-interval" -> "定时设置不合法，时间应为 HH:MM"
        code == "invalid-schedule-miss-policy" -> "错过触发的处理策略不合法"
        code == "invalid-agent-prompt" -> "模型指令不能为空，且不超过 4000 字"
        code == "invalid-agent-system-prompt" -> "系统提示不合法"
        code == "invalid-agent-tools" || code == "invalid-agent-tool" -> "模型工具配置不合法"
        code == "invalid-memory-text" -> "记忆内容不能为空，且不超过 2000 字"
        code == "invalid-has-content" -> "通知正文条件不合法"
        code == "has-content-requires-notification" -> "只有通知类事件才能读取正文"
        code == "title-contains-requires-notification" -> "只有通知类事件才能按标题筛选"
        code == "content-placeholders-require-has-content" -> "指令用了 \$event.title 或 \$event.text，请勾选“读取通知正文”"
        code == "invalid-title-contains" -> "标题关键字不合法"
        code == "invalid-screen-state" -> "屏幕状态条件不合法"
        code == "invalid-package-allowlist" -> "应用包名列表不合法"
        code == "invalid-conditions" -> "触发条件不合法"
        code == "invalid-action-type" -> "动作类型不合法"
        code == "invalid-rule" -> "规则数据不合法"
        code == "rule-not-found" -> "规则不存在，可能已被删除"
        code == "rule-save-failed" -> "保存失败，请稍后重试"
        code == "rule-admin-unavailable" -> "电脑端暂不支持在手机上管理规则"
        code == "enabled-must-be-boolean" -> "启停参数不合法"
        code == "invalid-target" -> "缺少规则 ID"
        code == "rule-toggle-failed" -> "切换启停失败"
        code == "rule-delete-failed" -> "删除失败"
        else -> "错误码：$code"
    }
}
