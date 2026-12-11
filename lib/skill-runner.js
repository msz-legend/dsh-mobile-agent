// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * SkillRunner — 确定性 Skill 重放执行器。
 *
 * 本模块不调用模型、不做意图理解、不做路由：只做加载、严格匹配、变量渲染、
 * 安全复核，然后把 plan 交给 flowRunner 一次审批下发 APP Agent。
 */
import { FLOW_BLOCKED_CAPS } from './flow-runner.js'
import { PHONE_RISK_BY_CAP, validatePlan } from './phone-plan-schema.js'
import { skillMatchesContext } from './skill-store.js'

/** 设备端原子页面校验所用的签名算法，须与 SkillReplayPrecheck.kt 一致。 */
const PAGE_SIGNATURE_ALGORITHM = 'page-signature-v1'

const PLACEHOLDER = /^\$([A-Za-z_][A-Za-z0-9_]*)$/
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** 递归渲染整字符串占位符 $name；不解析表达式，避免引入可执行语义。 */
export function renderSkillVariables(value, variables) {
  if (typeof value === 'string') {
    const match = PLACEHOLDER.exec(value)
    if (!match) return { ok: true, value, missing: null }
    const name = match[1]
    if (!Object.prototype.hasOwnProperty.call(variables, name) || variables[name] === undefined) {
      return { ok: false, value, missing: name }
    }
    return { ok: true, value: variables[name], missing: null }
  }
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const rendered = renderSkillVariables(item, variables)
      if (!rendered.ok) return rendered
      out.push(rendered.value)
    }
    return { ok: true, value: out, missing: null }
  }
  if (isPlainObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const rendered = renderSkillVariables(item, variables)
      if (!rendered.ok) return rendered
      out[key] = rendered.value
    }
    return { ok: true, value: out, missing: null }
  }
  return { ok: true, value, missing: null }
}

export function createSkillRunner({ skillStore, flowRunner, log = () => {} }) {
  async function run(request = {}) {
    const started = performance.now()
    const result = await replay(request)
    return { ...result, replayTimings: { totalMs: performance.now() - started } }
  }

  async function replay({ skillId, version, contentHash, variables = {}, context = {}, sessionId = '', deviceId = null } = {}) {
    if (typeof skillId !== 'string' || skillId.trim() === '') {
      return { status: 'error', error: { code: 'invalid-skill-id', message: 'skillId is required' } }
    }
    // The page check is bound to one device; never silently use another online device.
    if (typeof deviceId !== 'string' || deviceId.trim() === '') {
      return { status: 'error', error: { code: 'device-id-required', message: 'verified skill replay requires an explicit deviceId' } }
    }
    const skill = await skillStore.get(skillId.trim())
    if (skill === null) {
      return { status: 'error', error: { code: 'skill-not-found', message: `skill not found: ${skillId}` } }
    }
    if (skill.status !== 'verified') {
      return { status: 'error', error: { code: 'skill-not-verified', message: `skill is ${skill.status}, only verified skills replay` } }
    }

    const match = skillMatchesContext(skill, { ...context, version, contentHash })
    if (!match.ok) {
      return { status: 'error', error: { code: match.reason, message: `strict skill match failed: ${match.reason}`, detail: match } }
    }

    const declared = new Set(skill.variables.map((item) => item.name))
    const provided = variables && isPlainObject(variables) ? variables : {}
    for (const item of skill.variables) {
      if (item.required && (provided[item.name] === undefined || provided[item.name] === null || provided[item.name] === '')) {
        return {
          status: 'error',
          error: { code: 'missing-variable', message: `missing required variable: ${item.name}` },
        }
      }
      if (typeof item.maxLength === 'number' && typeof provided[item.name] === 'string' && provided[item.name].length > item.maxLength) {
        return {
          status: 'error',
          error: { code: 'variable-too-long', message: `variable ${item.name} exceeds ${item.maxLength} chars` },
        }
      }
      if (item.type === 'number' && provided[item.name] !== undefined) {
        const value = provided[item.name]
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return {
            status: 'error',
            error: { code: 'variable-type-mismatch', message: `variable ${item.name} must be a finite number` },
          }
        }
        if ((typeof item.min === 'number' && value < item.min) || (typeof item.max === 'number' && value > item.max)) {
          return {
            status: 'error',
            error: { code: 'variable-out-of-range', message: `variable ${item.name} outside [${item.min ?? '-∞'}, ${item.max ?? '+∞'}]` },
          }
        }
      }
    }
    for (const key of Object.keys(provided)) {
      if (!declared.has(key)) {
        return { status: 'error', error: { code: 'undeclared-variable', message: `undeclared variable: ${key}` } }
      }
    }

    const renderedSteps = []
    for (const step of skill.plan.steps) {
      const rendered = renderSkillVariables(step, provided)
      if (!rendered.ok) {
        return { status: 'error', error: { code: 'missing-variable', message: `missing variable in plan: ${rendered.missing}` } }
      }
      const renderedStep = rendered.value
      // A swipe with equal start/end Y is a caller-side "skip this group":
      // drop it here so no gesture reaches the device for a not-needed notch.
      // Only finite numbers count — undefined variables must not silently skip.
      if (
        renderedStep.cap === 'swipe' &&
        Number.isFinite(renderedStep.args.fromY) &&
        renderedStep.args.fromY === renderedStep.args.toY
      ) {
        continue
      }
      renderedSteps.push(renderedStep)
    }

    const plan = {
      intent: skill.plan.intent,
      steps: renderedSteps,
      on_failure: skill.plan.on_failure,
      max_steps: skill.plan.max_steps,
    }
    const validated = validatePlan(plan, { riskByCap: PHONE_RISK_BY_CAP })
    if (!validated.ok) {
      return { status: 'error', error: { code: 'invalid-rendered-plan', message: validated.error } }
    }
    const blocked = plan.steps.find((step) => FLOW_BLOCKED_CAPS.includes(step.cap))
    if (blocked) {
      return { status: 'error', error: { code: 'c3-cap-blocked', message: `skill step blocked: ${blocked.cap}` } }
    }

    // Caller-supplied context is not evidence of the current device page.
    // Bind a device-side, execute-time page check to this single dispatch: the
    // phone recomputes the signature immediately before plan steps and refuses
    // to run any step on a mismatch. strictDeviceId (in flow-runner) forbids
    // falling back to another online device.
    const verification = {
      algorithm: PAGE_SIGNATURE_ALGORITHM,
      expectedPackage: skill.package,
      expectedFingerprint: skill.pageSignature.fingerprint,
      preconditions: skill.preconditions,
    }
    // anchor: 模式把动态列表页的校验降级为「锚点 resourceId 必须存在」，
    // 设备端据此跳过全页指纹比对（列表内容每次都会变，指纹必然漂移）。
    if (
      skill.pageSignature.fingerprint.startsWith('anchor:') &&
      Array.isArray(skill.pageSignature.resourceIds) &&
      skill.pageSignature.resourceIds.length > 0
    ) {
      verification.expectedResourceIds = skill.pageSignature.resourceIds
    }
    try {
      const result = await flowRunner.run({
        plan,
        verification,
        callId: `skill-${skillId.trim()}`,
        deviceId,
        sessionId,
      })
      return result?.status === 'ok'
        ? { ...result, skillId: skill.id, skillVersion: skill.version, mode: 'deterministic-replay', modelRouted: false }
        : { ...result, skillId: skill.id, skillVersion: skill.version }
    } catch (error) {
      log?.(`[skill-runner] replay failed: ${error?.message ?? error}`)
      return {
        status: 'error',
        skillId: skill.id,
        skillVersion: skill.version,
        error: { code: 'replay-failed', message: error?.message ? String(error.message) : 'skill replay failed' },
      }
    }
  }

  return { run }
}
