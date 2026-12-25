// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.control

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RuleFormTest {
    @Test
    fun `new notification rule builds a v2 rule without id`() {
        val draft = RuleForm.Draft(
            name = "  微信重要消息  ",
            triggerEvent = RuleForm.TRIGGER_NOTIFICATION,
            packageName = " com.tencent.mm ",
            titleContains = "转账",
            hasContent = true,
            actionType = RuleForm.ACTION_AGENT,
            prompt = "  总结：\$event.title \$event.text  ",
            mode = RuleForm.MODE_EXECUTE,
        )
        val rule = RuleForm.build(null, draft)
        assertFalse(rule.has("id"))
        assertFalse(rule.has("enabled"))
        assertEquals("微信重要消息", rule.getString("name"))
        assertEquals("execute", rule.getString("mode"))
        val trigger = rule.getJSONObject("trigger")
        assertEquals("notification_posted", trigger.getString("event"))
        assertEquals("com.tencent.mm", trigger.getString("packageName"))
        assertFalse(trigger.has("schedule"))
        val conditions = rule.getJSONObject("conditions")
        assertTrue(conditions.getBoolean("hasContent"))
        assertEquals("转账", conditions.getString("titleContains"))
        val action = rule.getJSONObject("action")
        assertEquals("agent", action.getString("type"))
        assertEquals("总结：\$event.title \$event.text", action.getString("prompt"))
        assertFalse(action.has("title"))
        assertFalse(action.has("text"))
    }

    @Test
    fun `new rule defaults to shadow and omits empty optional fields`() {
        val rule = RuleForm.build(null, RuleForm.Draft())
        assertEquals("shadow", rule.getString("mode"))
        assertEquals("", rule.getString("name"))
        val trigger = rule.getJSONObject("trigger")
        assertEquals("notification_posted", trigger.getString("event"))
        assertFalse(trigger.has("packageName"))
        val conditions = rule.getJSONObject("conditions")
        assertFalse(conditions.getBoolean("hasContent"))
        assertFalse(conditions.has("titleContains"))
        val action = rule.getJSONObject("action")
        assertEquals("notify", action.getString("type"))
        assertFalse(action.has("title"))
        assertFalse(action.has("body"))
    }

    @Test
    fun `editing copies the whole rule and only writes form fields`() {
        val existing = JSONObject(
            """
            {
              "id": "phone-abc",
              "version": 2,
              "name": "晨报",
              "enabled": false,
              "mode": "shadow",
              "priority": 7,
              "cooldownMs": 120000,
              "validFrom": "2026-01-01T00:00:00.000Z",
              "trigger": { "event": "notification_posted", "packageName": "com.tencent.mm", "state": "posted" },
              "conditions": { "hasContent": true, "titleContains": "日报", "match": { "all": [ { "titleContains": "日报" }, { "not": [ { "titleContains": "广告" } ] } ] } },
              "action": { "type": "agent", "prompt": "旧指令", "systemPrompt": "你是助手", "tools": ["memory.search"], "model": "deepseek" }
            }
            """.trimIndent(),
        )
        val draft = RuleForm.draftOf(existing)
        assertTrue(draft.actionEditable)
        assertEquals("com.tencent.mm", draft.packageName)
        assertEquals("日报", draft.titleContains)
        assertEquals("旧指令", draft.prompt)
        assertEquals("shadow", draft.mode)

        val rule = RuleForm.build(existing, draft.copy(prompt = "新指令", mode = RuleForm.MODE_EXECUTE, name = "晨报 v2"))
        assertEquals("phone-abc", rule.getString("id"))
        assertEquals(2, rule.getInt("version"))
        assertFalse(rule.getBoolean("enabled"))
        assertEquals(7, rule.getInt("priority"))
        assertEquals(120000, rule.getLong("cooldownMs"))
        assertEquals("2026-01-01T00:00:00.000Z", rule.getString("validFrom"))
        assertEquals("execute", rule.getString("mode"))
        assertEquals("晨报 v2", rule.getString("name"))
        assertEquals("posted", rule.getJSONObject("trigger").getString("state"))
        assertTrue(rule.getJSONObject("conditions").has("match"))
        val action = rule.getJSONObject("action")
        assertEquals("新指令", action.getString("prompt"))
        assertEquals("你是助手", action.getString("systemPrompt"))
        assertEquals("deepseek", action.getString("model"))
        assertEquals("memory.search", action.getJSONArray("tools").getString(0))
    }

    @Test
    fun `read-only action types are kept untouched on the phone`() {
        val existing = JSONObject(
            """
            {
              "id": "app-notification-to-notes",
              "enabled": true,
              "mode": "execute",
              "trigger": { "event": "notification_posted", "packageName": "com.dsh.mobilebridge" },
              "conditions": { "hasContent": true, "titleContains": "PA app notify test" },
              "action": { "type": "plan", "steps": [ { "cap": "launch_app", "args": { "package": "com.coloros.note" } } ] }
            }
            """.trimIndent(),
        )
        val draft = RuleForm.draftOf(existing)
        assertFalse(draft.actionEditable)
        assertEquals("plan", draft.actionType)
        assertEquals("app-notification-to-notes", draft.name)

        val rule = RuleForm.build(
            existing,
            draft.copy(name = "改名", packageName = "com.tencent.mm", mode = RuleForm.MODE_SHADOW),
        )
        assertEquals("改名", rule.getString("name"))
        val action = rule.getJSONObject("action")
        assertEquals("plan", action.getString("type"))
        assertEquals("launch_app", action.getJSONArray("steps").getJSONObject(0).getString("cap"))
        assertEquals("com.tencent.mm", rule.getJSONObject("trigger").getString("packageName"))
        // 包名改了：旧 allowlist 必须移除，否则会出现 AND 冲突。
        assertFalse(rule.getJSONObject("conditions").has("packageAllowlist"))
        assertEquals("shadow", rule.getString("mode"))
    }

    @Test
    fun `switching action type starts a clean action object`() {
        val existing = JSONObject(
            """
            {
              "id": "r1",
              "trigger": { "event": "notification_posted" },
              "conditions": { "hasContent": true },
              "action": { "type": "notify", "title": "旧标题", "body": "旧正文" }
            }
            """.trimIndent(),
        )
        val draft = RuleForm.draftOf(existing)
        assertEquals("notify", draft.actionType)
        assertEquals("旧标题", draft.notifyTitle)
        val rule = RuleForm.build(
            existing,
            draft.copy(actionType = RuleForm.ACTION_AGENT, prompt = " 总结一下 "),
        )
        val action = rule.getJSONObject("action")
        assertEquals("agent", action.getString("type"))
        assertEquals("总结一下", action.getString("prompt"))
        assertFalse(action.has("title"))
        assertFalse(action.has("body"))

        val memory = RuleForm.build(existing, draft.copy(actionType = RuleForm.ACTION_MEMORY, memoryText = " 记住我喜欢紧凑的日报 "))
        assertEquals("memory", memory.getJSONObject("action").getString("type"))
        assertEquals("记住我喜欢紧凑的日报", memory.getJSONObject("action").getString("text"))
        assertFalse(memory.getJSONObject("action").has("prompt"))
    }

    @Test
    fun `schedule trigger carries time and preserves miss policy`() {
        val existing = JSONObject(
            """
            {
              "id": "daily",
              "trigger": { "event": "schedule", "schedule": { "at": "08:00", "missPolicy": "catch-up" } },
              "conditions": {},
              "action": { "type": "notify", "body": "早上好" }
            }
            """.trimIndent(),
        )
        val draft = RuleForm.draftOf(existing)
        assertEquals("08:00", draft.scheduleAt)
        assertEquals(RuleForm.TRIGGER_SCHEDULE, draft.triggerEvent)
        val rule = RuleForm.build(existing, draft.copy(scheduleAt = "07:30", packageName = "com.tencent.mm"))
        val trigger = rule.getJSONObject("trigger")
        assertEquals("schedule", trigger.getString("event"))
        assertFalse(trigger.has("packageName"))
        val schedule = trigger.getJSONObject("schedule")
        assertEquals("07:30", schedule.getString("at"))
        assertEquals("catch-up", schedule.getString("missPolicy"))
    }

    @Test
    fun `legacy package allowlist survives an untouched save and is dropped when package changes`() {
        val existing = JSONObject(
            """
            {
              "id": "legacy",
              "trigger": { "event": "notification_posted" },
              "conditions": { "packageAllowlist": ["com.a", "com.b"], "hasContent": false },
              "action": { "type": "notify" }
            }
            """.trimIndent(),
        )
        assertEquals("com.a", RuleForm.packageOf(existing))
        val draft = RuleForm.draftOf(existing)
        assertEquals("com.a", draft.packageName)
        val untouched = RuleForm.build(existing, draft)
        assertEquals(2, untouched.getJSONObject("conditions").getJSONArray("packageAllowlist").length())
        assertEquals("com.a", untouched.getJSONObject("trigger").getString("packageName"))

        val changed = RuleForm.build(existing, draft.copy(packageName = "com.c"))
        assertFalse(changed.getJSONObject("conditions").has("packageAllowlist"))
        assertEquals("com.c", changed.getJSONObject("trigger").getString("packageName"))
    }

    @Test
    fun `switching to foreground app drops notification-only conditions`() {
        val existing = JSONObject(
            """
            {
              "id": "fg",
              "trigger": { "event": "notification_posted", "packageName": "com.tencent.mm", "state": "posted" },
              "conditions": { "hasContent": true, "titleContains": "日报", "timeWindow": { "from": "08:00", "to": "09:00" } },
              "action": { "type": "notify" }
            }
            """.trimIndent(),
        )
        val draft = RuleForm.draftOf(existing)
        val rule = RuleForm.build(existing, draft.copy(triggerEvent = RuleForm.TRIGGER_FOREGROUND))
        val trigger = rule.getJSONObject("trigger")
        assertEquals("foreground_app", trigger.getString("event"))
        assertEquals("com.tencent.mm", trigger.getString("packageName"))
        assertFalse(trigger.has("state"))
        val conditions = rule.getJSONObject("conditions")
        assertFalse(conditions.has("hasContent"))
        assertFalse(conditions.has("titleContains"))
        assertTrue(conditions.has("timeWindow"))
    }

    @Test
    fun `a built rule round-trips through draftOf and rebuilds identically`() {
        val original = RuleForm.Draft(
            name = "日报摘要",
            triggerEvent = RuleForm.TRIGGER_NOTIFICATION,
            packageName = "com.tencent.mm",
            titleContains = "订阅",
            hasContent = true,
            actionType = RuleForm.ACTION_MEMORY,
            memoryText = "记住这份日报的来源",
            mode = RuleForm.MODE_EXECUTE,
        )
        val rule = RuleForm.build(null, original)
        val draft = RuleForm.draftOf(rule)
        assertEquals("日报摘要", draft.name)
        assertEquals("com.tencent.mm", draft.packageName)
        assertEquals("订阅", draft.titleContains)
        assertTrue(draft.hasContent)
        assertEquals(RuleForm.ACTION_MEMORY, draft.actionType)
        assertEquals("记住这份日报的来源", draft.memoryText)
        assertEquals("execute", draft.mode)
        assertEquals(rule.toString(), RuleForm.build(null, draft).toString())
    }

    @Test
    fun `nested rule JSON survives a frame extra map`() {
        val rule = RuleForm.build(null, RuleForm.Draft(name = "嵌套", actionType = RuleForm.ACTION_NOTIFY))
        val frame = JSONObject(mapOf("type" to "personal_agent_act", "op" to "rule_save", "extra" to mapOf("rule" to rule)))
        val parsed = JSONObject(frame.toString())
        assertEquals("嵌套", parsed.getJSONObject("extra").getJSONObject("rule").getString("name"))
    }

    @Test
    fun `summaries describe trigger and action for the rule list`() {
        val notification = RuleForm.build(
            null,
            RuleForm.Draft(
                name = "微信日报",
                packageName = "com.tencent.mm",
                titleContains = "日报",
                actionType = RuleForm.ACTION_NOTIFY,
                notifyTitle = "日报到了",
            ),
        )
        assertEquals("微信日报", RuleForm.displayName(notification))
        assertEquals("收到通知 · com.tencent.mm · 标题含 日报", RuleForm.triggerSummary(notification))
        assertEquals("通知我：日报到了", RuleForm.actionSummary(notification))

        val schedule = RuleForm.build(
            null,
            RuleForm.Draft(
                triggerEvent = RuleForm.TRIGGER_SCHEDULE,
                scheduleAt = "07:30",
                actionType = RuleForm.ACTION_AGENT,
                prompt = "生成今天的待办清单并提醒我",
            ),
        )
        assertEquals("每天 07:30", RuleForm.triggerSummary(schedule))
        assertTrue(RuleForm.actionSummary(schedule).startsWith("模型处理：生成今天的待办清单"))
        assertEquals("执行工作流", RuleForm.actionLabel("workflow"))
        assertEquals("phone-1", RuleForm.displayName(JSONObject(mapOf("id" to "phone-1"))))
    }

    @Test
    fun `labels and error text cover phone form options`() {
        assertEquals(6, RuleForm.TRIGGER_EVENTS.size)
        assertEquals("收到通知", RuleForm.triggerLabel("notification_posted"))
        assertEquals("每天定时", RuleForm.triggerLabel("schedule"))
        assertEquals("切换到前台应用", RuleForm.triggerLabel("foreground_app"))
        assertEquals("让模型处理", RuleForm.actionLabel("agent"))
        assertEquals("执行", RuleForm.modeLabel("execute"))
        assertEquals("影子", RuleForm.modeLabel("shadow"))
        assertTrue(RuleForm.modeItemLabel("shadow").contains("影子"))
        assertTrue(RuleForm.modeItemLabel("execute").contains("执行"))
        assertTrue(RuleForm.isTimeValid("00:00"))
        assertTrue(RuleForm.isTimeValid("23:59"))
        assertFalse(RuleForm.isTimeValid("24:00"))
        assertFalse(RuleForm.isTimeValid("8:00"))
        assertTrue(RuleForm.errorText("content-placeholders-require-has-content").contains("读取通知正文"))
        assertTrue(RuleForm.errorText("rule-not-found").contains("不存在"))
        assertTrue(RuleForm.errorText("blocked-cap:plan").contains("blocked-cap:plan"))
        assertTrue(RuleForm.errorText("some-new-code").contains("some-new-code"))
        assertEquals("未知错误", RuleForm.errorText(""))
    }
}
