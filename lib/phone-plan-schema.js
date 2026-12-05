// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 声明式 JSON DSL schema（架构 spec 任务 6，仅 PC 侧校验）。
 *
 * 设计边界：这是受限 DSL，不是脚本语言——只允许 steps / on_failure / max_steps；
 * 无条件、无循环、无任意代码、无未知字段。审批粒度由能力自身 riskLevel 决定，
 * 脚本里的 riskLevel 字段一律拒绝，无法把高风险动作伪装成低风险来批量跳过审批。
 * 真源：手机 CapabilityCatalog.kt；这里只用注入的 riskByCap 镜像做分组，不硬编码分级。
 */

export const PLAN_ALLOWED_FIELDS = Object.freeze(['intent', 'steps', 'on_failure', 'max_steps'])

/**
 * PC 侧风险分级镜像（真源 = 手机 CapabilityCatalog.kt 的 riskLevel）。
 * 测试 static-contract / plan-runner 断言 17 个 id 与之对齐。
 * HIGH = 会改变外部状态/不可逆；LOW = 只读/导航。
 */
export const PHONE_RISK_BY_CAP = Object.freeze({
  tap: 'HIGH', input_text: 'HIGH', swipe: 'HIGH', make_call: 'HIGH', send_sms: 'HIGH',
  set_brightness: 'HIGH', set_volume: 'HIGH', collect_list: 'HIGH',
  launch_app: 'LOW', back: 'LOW', home: 'LOW', recents: 'LOW', wait_ui: 'LOW',
  get_ui_tree: 'LOW', screenshot: 'LOW', observe: 'LOW', get_state: 'LOW',
})
export const STEP_ALLOWED_FIELDS = Object.freeze(['cap', 'args'])
export const ON_FAILURE_VALUES = Object.freeze(['stop_and_report', 'continue'])
export const MAX_STEPS_DEFAULT = 32
export const MAX_STEPS_HARD = 64
const CONTROL_FLOW_KEYS = new Set([
  'if', 'else', 'while', 'for', 'loop', 'goto', 'switch', 'case', 'break', 'continue',
  'function', 'fn', 'eval', 'code', 'script', 'condition', 'when', 'do', 'return',
  'riskLevel', 'risk', 'approval', 'approve', 'autoApprove', 'bypass',
])

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** 递归检查 args 内是否含控制流 / 伪装字段。 */
function scanArgs(obj, path = 'args') {
  if (!isPlainObject(obj) && !Array.isArray(obj)) return null
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      const hit = scanArgs(obj[i], `${path}[${i}]`)
      if (hit) return hit
    }
    return null
  }
  for (const key of Object.keys(obj)) {
    if (CONTROL_FLOW_KEYS.has(key)) return `${path}.${key}`
    const hit = scanArgs(obj[key], `${path}.${key}`)
    if (hit) return hit
  }
  return null
}

/**
 * @param {unknown} raw
 * @param {{riskByCap?: Record<string,'HIGH'|'LOW'>, maxSteps?: number, groupRisks?: boolean}} opts
 */
export function validatePlan(raw, opts = {}) {
  if (!isPlainObject(raw)) return { ok: false, error: 'plan must be an object' }
  for (const key of Object.keys(raw)) {
    if (!PLAN_ALLOWED_FIELDS.includes(key)) return { ok: false, error: `unknown field: ${key}` }
  }
  const steps = raw.steps
  if (!Array.isArray(steps) || steps.length === 0) return { ok: false, error: 'steps must be a non-empty array' }
  const hardMax = Number.isFinite(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : MAX_STEPS_DEFAULT
  const limit = Math.min(hardMax, MAX_STEPS_HARD)
  if (steps.length > limit) return { ok: false, error: `steps over limit (${steps.length} > ${limit})` }

  const riskByCap = opts.riskByCap && typeof opts.riskByCap === 'object' ? opts.riskByCap : null
  const normalized = []
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i]
    if (!isPlainObject(step)) return { ok: false, error: `steps[${i}] must be an object` }
    for (const key of Object.keys(step)) {
      if (!STEP_ALLOWED_FIELDS.includes(key)) {
        return { ok: false, error: `steps[${i}] unknown field: ${key}` }
      }
    }
    if (typeof step.cap !== 'string' || step.cap.trim() === '') {
      return { ok: false, error: `steps[${i}].cap must be a non-empty string` }
    }
    const args = step.args === undefined ? {} : step.args
    if (!isPlainObject(args)) return { ok: false, error: `steps[${i}].args must be an object` }
    const badKey = scanArgs(args, `steps[${i}].args`)
    if (badKey) return { ok: false, error: `control/risk spoof field rejected: ${badKey}` }
    if (riskByCap && !(step.cap in riskByCap)) {
      return { ok: false, error: `steps[${i}].cap not registered: ${step.cap}` }
    }
    normalized.push({ cap: step.cap, args })
  }

  const onFailure = raw.on_failure === undefined ? 'stop_and_report' : raw.on_failure
  if (!ON_FAILURE_VALUES.includes(onFailure)) return { ok: false, error: `invalid on_failure: ${onFailure}` }
  const maxSteps = raw.max_steps === undefined ? MAX_STEPS_DEFAULT : raw.max_steps
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STEPS_HARD) {
    return { ok: false, error: `invalid max_steps: ${maxSteps}` }
  }

  const plan = {
    intent: typeof raw.intent === 'string' ? raw.intent : '',
    steps: normalized,
    on_failure: onFailure,
    max_steps: maxSteps,
  }
  const result = { ok: true, plan }
  if (opts.groupRisks && riskByCap) {
    result.groups = groupByRisk(normalized, riskByCap)
  }
  return result
}

/**
 * 连续 LOW 合并为一批；HIGH 独立成组（先提交前面的 LOW 批，再单独弹卡）。
 * 每组 {risk, caps, steps}。
 */
export function groupByRisk(steps, riskByCap) {
  const groups = []
  for (const step of steps) {
    const risk = riskByCap[step.cap] === 'HIGH' ? 'HIGH' : 'LOW'
    const last = groups[groups.length - 1]
    if (last && last.risk === risk && risk === 'LOW') {
      last.caps.push(step.cap)
      last.steps.push(step)
    } else {
      groups.push({ risk, caps: [step.cap], steps: [step] })
    }
  }
  return groups
}
