// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * phone_flow — 一次审批的多步手机流程执行器。
 *
 * 与 plan-runner 的区别：plan-runner 按 HIGH/LOW 分组弹卡；phone_flow 把整段
 * 非 C3 计划合成一次审批（手机模式开启时由 approval-bridge 自动放行），然后
 * 把完整 plan 交给手机 PlanRouter。C3 能力在 PC 侧硬拦，不进入审批也绝不下发。
 */

import { validatePlan, MAX_STEPS_HARD } from './phone-plan-schema.js'
import { rejectPlanC2 } from './plan-c2-gate.js'

/** 长期红线：电话/短信不允许作为流程步骤，也不允许被“一次审批”批量放行。 */
export const FLOW_BLOCKED_CAPS = Object.freeze(['make_call', 'send_sms'])

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const validateVerification = (value) => {
  if (value === null || value === undefined) return { ok: true, value: null }
  if (!isPlainObject(value)) return { ok: false, error: 'verification must be an object' }
  if (value.algorithm !== 'page-signature-v1') return { ok: false, error: 'unsupported page signature algorithm' }
  if (typeof value.expectedPackage !== 'string' || value.expectedPackage.trim() === '') return { ok: false, error: 'expectedPackage is required' }
  if (typeof value.expectedFingerprint !== 'string' || value.expectedFingerprint.trim() === '') return { ok: false, error: 'expectedFingerprint is required' }
  if (value.preconditions !== undefined && !Array.isArray(value.preconditions)) return { ok: false, error: 'preconditions must be an array' }
  return { ok: true, value }
}

const clean = (value) => {
  if (value === undefined || value === null) return undefined
  if (Array.isArray(value)) return value.map(clean).filter((v) => v !== undefined)
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const next = clean(item)
      if (next !== undefined) out[key] = next
    }
    return out
  }
  return value
}

export function createFlowRunner({ bridge, controlPlane, riskByCap, log = () => {} }) {
  async function run(request) {
    const started = performance.now()
    const timings = { approvalMs: 0, executionMs: 0 }
    const result = await runPlan(request, timings)
    return { ...result, timings: { ...timings, totalMs: performance.now() - started } }
  }

  async function runPlan({ plan, callId = 'flow', deviceId, sessionId = '', verification = null }, timings) {
    // 与 plan-runner 一致：按硬上限 64 校验，兼容 DSL repeat 展开的合法计划。
    const validated = validatePlan(plan, { riskByCap, maxSteps: MAX_STEPS_HARD })
    if (!validated.ok) {
      return { status: 'error', error: { code: 'invalid_plan', message: validated.error } }
    }
    const checkedVerification = validateVerification(verification)
    if (!checkedVerification.ok) {
      return { status: 'error', error: { code: 'invalid-verification', message: checkedVerification.error } }
    }

    const blocked = (validated.plan.steps || []).find((s) => FLOW_BLOCKED_CAPS.includes(s.cap))
    if (blocked) {
      return {
        status: 'error',
        error: { code: 'c3-cap-blocked', message: `flow step cap blocked by long-term C3 policy: ${blocked.cap}` },
      }
    }

    const steps = validated.plan.steps
    const c2Error = rejectPlanC2(steps)
    if (c2Error) return { status: 'error', error: c2Error }
    const description = steps.map((s, i) => `${i + 1}. ${s.cap} ${JSON.stringify(s.args)}`).join('; ')
    const approvalStarted = performance.now()
    const approval = await bridge.requestDeviceApproval({
      toolName: 'phone_control',
      callId: `${callId}-flow`,
      args: {
        action: 'run_plan',
        risk: 'MIXED',
        caps: steps.map((s) => s.cap),
        steps,
        ...(checkedVerification.value ? { verification: checkedVerification.value } : {}),
      },
      sentence: `一次审批执行 ${steps.length} 步非 C3 手机流程`,
      detail: checkedVerification.value
        ? `${description}\n执行前设备端校验：${checkedVerification.value.expectedPackage} / ${checkedVerification.value.expectedFingerprint}`
        : description,
      sessionId,
    })
    timings.approvalMs = performance.now() - approvalStarted
    if (approval !== 'allowed-once') {
      return {
        status: 'error',
        error: { code: `approval-${approval}`, message: `phone_flow not approved (${approval})` },
      }
    }

    const instruction = {
      instructionId: `${callId}-flow-${Date.now().toString(36)}`,
      sessionId,
      deviceId,
      action: 'run_plan',
      payload: {
        plan: {
          intent: validated.plan.intent,
          steps,
          on_failure: validated.plan.on_failure,
          max_steps: validated.plan.max_steps,
        },
        planId: callId,
        ...(checkedVerification.value ? { verification: checkedVerification.value } : {}),
      },
      timeoutMs: 60_000,
      issuedAt: Date.now(),
      strictDeviceId: checkedVerification.value !== null,
    }

    const executionStarted = performance.now()
    try {
      const res = await controlPlane.execute(deviceId, instruction)
      const results = Array.isArray(res?.data?.results) ? res.data.results : []
      const failedStep = results.find((result) => result?.status === 'error')
      const status = failedStep ? 'error' : (res?.status ?? 'ok')
      return clean({
        status,
        data: { ...(res?.data ?? {}), results, approval: 'once-or-auto' },
        error: res?.error ?? (failedStep ? { code: failedStep.code, message: failedStep.message } : undefined),
        summary: `phone_flow ${status === 'ok' ? 'completed' : 'failed'}: ${results.length}/${steps.length} steps reported`,
      })
    } catch (error) {
      log?.(`[phone-flow] execution failed: ${error?.message ?? error}`)
      return {
        status: 'error',
        error: { code: 'execution_failed', message: error?.message ? String(error.message) : 'phone_flow execution failed' },
      }
    } finally {
      timings.executionMs = performance.now() - executionStarted
    }
  }

  return { run }
}
