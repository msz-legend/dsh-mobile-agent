// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

package com.dsh.mobilebridge.capabilities.actions

import android.content.Context
import com.dsh.mobilebridge.AccessibilityServiceImpl
import com.dsh.mobilebridge.PowerManagerHolder
import com.dsh.mobilebridge.capabilities.*
import org.json.JSONObject

/** Base for capabilities that require a connected AccessibilityService. */
abstract class ServiceCapability(
    override val id: String,
    override val riskLevel: RiskLevel
) : Capability {
    override val minSdk: Int = 29
    override val requiredPermissions: List<String> = emptyList()

    override fun probe(ctx: ExecContext): CapStatus {
        val s = ctx.service
        return when {
            s == null -> CapStatus(false, "无障碍服务未连接")
            !s.isServiceConnected() -> CapStatus(false, "无障碍服务已关闭")
            else -> CapStatus(true)
        }
    }

    override fun fallback(reason: String): CapResult = CapResult.Fail("unavailable", reason)

    override suspend fun execute(p: JSONObject, ctx: ExecContext): CapResult {
        validate(p)?.let { return it }
        val st = probe(ctx)
        if (!st.available) {
            // 失败时按画像字段给可操作的降级路径（四品牌通用，无品牌分支）。
            val advice = DegradationAdvisor.advise(id, ctx.profile ?: DeviceCapabilityProfile())
            return fallback(if (advice.isNotBlank() && advice != "请检查无障碍权限与前台服务后重试") "$advice（${st.reason}）" else st.reason)
        }
        return doExecute(p, ctx.service!!)
    }

    protected open fun validate(p: JSONObject): CapResult.Fail? = null
    protected abstract suspend fun doExecute(p: JSONObject, svc: AccessibilityServiceImpl): CapResult

    protected fun selectorOf(p: JSONObject): com.dsh.mobilebridge.control.Selector? {
        val json = p.optJSONObject("selector") ?: return null
        val by = jstr(json, "by", "")
        val value = jstr(json, "value", "")
        if (by.isEmpty() || value.isEmpty()) return null
        val matchIndex = if (json.has("matchIndex")) jint(json, "matchIndex", 0) else null
        return com.dsh.mobilebridge.control.Selector(by, value, matchIndex)
    }
}

/** Base for capabilities that act through an Android Context (settings / intents). */
abstract class ContextCapability(
    override val id: String,
    override val riskLevel: RiskLevel = RiskLevel.HIGH
) : Capability {
    override val minSdk: Int = 29
    override val requiredPermissions: List<String> = emptyList()

    protected fun effectiveContext(ctx: ExecContext): Context? =
        ctx.androidContext ?: PowerManagerHolder.context

    override fun probe(ctx: ExecContext): CapStatus {
        val c = effectiveContext(ctx)
        return if (c == null) CapStatus(false, "应用上下文不可用") else CapStatus(true)
    }

    override fun fallback(reason: String): CapResult = CapResult.Fail("unavailable", reason)

    override suspend fun execute(p: JSONObject, ctx: ExecContext): CapResult {
        validate(p)?.let { return it }
        val st = probe(ctx)
        if (!st.available) return fallback(st.reason)
        return doExecute(p, effectiveContext(ctx)!!)
    }

    protected open fun validate(p: JSONObject): CapResult.Fail? = null
    protected abstract fun doExecute(p: JSONObject, c: Context): CapResult
}

private fun invalid(msg: String) = CapResult.Fail("invalid_payload", msg)
