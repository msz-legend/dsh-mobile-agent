// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Workflow DSL 编译器（决策③/⑦）。
 *
 * YAML 工作流把多个 APP 维度 skill 与原生设备步串联成一次 run_plan 下发。
 * 编译期完成全部静态校验（fail-closed）；运行期安全仍由三层兜底：
 * 设备端 precheck（指纹/包名/ precondition）→ plan 校验 → C3 禁步。
 *
 * 步骤形态：
 *   - { skill: <id>, vars?: {...} }      展开 store 内 verified skill（决策⑥：读最新磁盘版）
 *   - { cap: <name>, args?: {...} }      原生设备步（cap 必须已知且非 C3 禁步）
 *   - { expect: {by, value, timeoutMs?, matchIndex?} }   语义等待，编译为 wait_ui（决策⑦）
 *   - { wait_ui: {by, value, timeoutMs?, matchIndex?} }  同 expect 的显式糖
 *
 * 任意步骤可带 repeat: <int|$var>（整数 ∈ [0,64]；0 省略该步；缺变量/非整数
 * fail-closed；展开后总步数按 MAX_STEPS_HARD=64 校验）。delta 等数值仍由调用方
 * 计算，DSL 不引入表达式语义（决策③防注入）。
 *
 * 变量优先级：CLI --var > 步骤 vars > 文档级 vars。
 * 占位符语义与 skill-runner.renderSkillVariables 完全一致（整串 $name）。
 */
import { parse } from 'yaml'
import { PHONE_RISK_BY_CAP, MAX_STEPS_HARD, validatePlan } from './phone-plan-schema.js'
import { FLOW_BLOCKED_CAPS } from './flow-runner.js'
import { renderSkillVariables } from './skill-runner.js'

export const DEFAULT_EXPECT_TIMEOUT_MS = 5000
const ON_FAILURE_VALUES = new Set(['stop_and_report', 'continue'])
const SELECTOR_KEYS = new Set(['resourceId', 'text', 'description'])

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

/** repeat 步数上限：与 plan 层 MAX_STEPS_HARD 对齐（多步 repeat 叠加仍受 plan 总步数校验）。 */
const REPEAT_MAX = 64

/**
 * repeat 预展开：{..., repeat: <int|$var>} → N 份去 repeat 的同一步（0 份省略该步）。
 * $var 走 renderSkillVariables 整串替换语义（CLI --var > 文档 vars）；缺变量、
 * 非整数、越界一律 fail-closed。delta 数值本身仍由调用方计算（决策③防注入不破）。
 */
function expandRepeat(step, vars) {
  if (step.repeat === undefined) return { ok: true, steps: [step] }
  let count = step.repeat
  if (typeof count === 'string') {
    const rendered = renderSkillVariables(count, vars)
    if (!rendered.ok) return { ok: false, error: `missing variable in repeat: $${rendered.missing}` }
    count = rendered.value
  }
  const num = typeof count === 'number' ? count : Number(count)
  if (!Number.isInteger(num) || num < 0 || num > REPEAT_MAX) {
    return { ok: false, error: `repeat must be an integer in [0, ${REPEAT_MAX}]: ${String(step.repeat)} (resolved: ${String(count)})` }
  }
  const body = { ...step }
  delete body.repeat
  return { ok: true, steps: Array.from({ length: num }, () => body) }
}

/** 把 DSL 文档文本编译为设备 plan；返回 {ok, plan, warnings} 或 {ok:false, errors}。 */
export function compileWorkflowText(text, { skills = [], vars = {} } = {}) {
  let doc
  try {
    doc = parse(text)
  } catch (error) {
    return { ok: false, errors: [{ step: null, message: `YAML parse error: ${error.message}` }] }
  }
  return compileWorkflow(doc, { skills, vars })
}

export function compileWorkflow(doc, { skills = [], vars = {} } = {}) {
  const errors = []
  const warnings = []
  if (!isPlainObject(doc)) {
    return { ok: false, errors: [{ step: null, message: 'workflow document must be a mapping' }] }
  }
  if (typeof doc.name !== 'string' || doc.name.trim() === '') {
    errors.push({ step: null, message: 'name is required (non-empty string)' })
  }
  if (doc.on_failure !== undefined && !ON_FAILURE_VALUES.has(doc.on_failure)) {
    errors.push({ step: null, message: `on_failure must be one of ${[...ON_FAILURE_VALUES].join('/')}` })
  }
  if (!Array.isArray(doc.steps) || doc.steps.length === 0) {
    errors.push({ step: null, message: 'steps must be a non-empty array' })
  }
  if (errors.length > 0) return { ok: false, errors }

  const docVars = isPlainObject(doc.vars) ? doc.vars : {}
  const compiled = []

  // Phase 1: repeat 预展开（fail-closed；展开后步数归零交给 plan 校验兜底）。
  const expandedSteps = []
  doc.steps.forEach((step, index) => {
    const label = `steps[${index}]`
    if (!isPlainObject(step)) {
      expandedSteps.push(step)
      return
    }
    const rep = expandRepeat(step, { ...docVars, ...vars })
    if (!rep.ok) {
      errors.push({ step: label, message: rep.error })
      return
    }
    expandedSteps.push(...rep.steps)
  })
  if (errors.length > 0) return { ok: false, errors, warnings }

  expandedSteps.forEach((step, index) => {
    const label = `steps[${index}]`
    if (!isPlainObject(step)) {
      errors.push({ step: label, message: 'step must be a mapping' })
      return
    }
    const forms = ['skill', 'cap', 'expect', 'wait_ui'].filter((key) => step[key] !== undefined)
    if (forms.length !== 1) {
      errors.push({ step: label, message: `step must have exactly one of: skill / cap / expect / wait_ui (got ${forms.length})` })
      return
    }

    if (step.skill !== undefined) {
      const result = expandSkillStep(step, { skills, mergedVars: { ...docVars, ...vars }, label })
      if (result.errors.length > 0) errors.push(...result.errors)
      if (result.warnings.length > 0) warnings.push(...result.warnings)
      compiled.push(...result.steps)
      return
    }

    if (step.expect !== undefined || step.wait_ui !== undefined) {
      const body = step.expect ?? step.wait_ui
      const built = buildWaitUi(body, label)
      if (built.error) errors.push({ step: label, message: built.error })
      else compiled.push(built.step)
      return
    }

    // 原生 cap 步：args 里的 $name 占位符按合并变量渲染（缺变量即报错）。
    if (typeof step.cap !== 'string' || step.cap.trim() === '') {
      errors.push({ step: label, message: 'cap must be a non-empty string' })
      return
    }
    if (!PHONE_RISK_BY_CAP[step.cap]) {
      errors.push({ step: label, message: `unknown cap: ${step.cap}` })
      return
    }
    if (FLOW_BLOCKED_CAPS.includes(step.cap)) {
      errors.push({ step: label, message: `blocked cap by standing policy: ${step.cap}` })
      return
    }
    if (step.args !== undefined && !isPlainObject(step.args)) {
      errors.push({ step: label, message: 'args must be a mapping when present' })
      return
    }
    const rendered = renderSkillVariables(step.args ?? {}, { ...docVars, ...vars })
    if (!rendered.ok) {
      errors.push({ step: label, message: `missing variable in args: $${rendered.missing}` })
      return
    }
    compiled.push({ cap: step.cap, args: rendered.value })
  })

  if (errors.length > 0) return { ok: false, errors, warnings }

  const plan = {
    intent: typeof doc.description === 'string' && doc.description.trim() !== '' ? doc.description.trim() : doc.name,
    steps: compiled,
    on_failure: doc.on_failure ?? 'stop_and_report',
    max_steps: compiled.length,
  }
  // repeat 展开可越过 plan 默认 32 步预算（如 minute delta 最多 59 次拨轮 + 基础步），
  // 编译器按 plan 层硬上限 MAX_STEPS_HARD 校验；run 层预算另行生效。
  const validated = validatePlan(plan, { riskByCap: PHONE_RISK_BY_CAP, maxSteps: MAX_STEPS_HARD })
  if (!validated.ok) {
    return { ok: false, errors: [{ step: null, message: `plan validation failed: ${validated.error}` }], warnings }
  }
  return { ok: true, plan, warnings }
}

/** 展开 {skill, vars} 步：读 store 最新版，校验 verified + 变量，渲染并拼接步骤。 */
function expandSkillStep(step, { skills, mergedVars, label }) {
  const errors = []
  const warnings = []
  const steps = []
  const skillId = typeof step.skill === 'string' ? step.skill.trim() : ''
  if (skillId === '') {
    errors.push({ step: label, message: 'skill must be a non-empty string id' })
    return { errors, warnings, steps }
  }
  const skill = skills.find((entry) => entry && entry.id === skillId)
  if (skill === undefined) {
    errors.push({ step: label, message: `skill not found in store: ${skillId}` })
    return { errors, warnings, steps }
  }
  if (skill.status !== 'verified') {
    errors.push({ step: label, message: `skill ${skillId} is ${skill.status}, only verified skills compile` })
    return { errors, warnings, steps }
  }
  if (step.vars !== undefined && !isPlainObject(step.vars)) {
    errors.push({ step: label, message: 'step vars must be a mapping' })
    return { errors, warnings, steps }
  }
  const declared = skill.variables ?? []
  const provided = { ...mergedVars, ...(step.vars ?? {}) }
  // 镜像 skill-runner 的变量校验：required 必须给出；number 型必须有限且在范围内。
  const coerced = { ...provided }
  for (const item of declared) {
    const value = coerced[item.name]
    if (value === undefined || value === null || value === '') {
      if (item.required) {
        errors.push({ step: label, message: `skill ${skillId}: missing required variable ${item.name}` })
      }
      continue
    }
    if (item.type === 'number') {
      const num = typeof value === 'number' ? value : Number(value)
      if (!Number.isFinite(num)) {
        errors.push({ step: label, message: `skill ${skillId}: variable ${item.name} must be a finite number` })
        continue
      }
      if ((typeof item.min === 'number' && num < item.min) || (typeof item.max === 'number' && num > item.max)) {
        errors.push({ step: label, message: `skill ${skillId}: variable ${item.name} outside [${item.min ?? '-∞'}, ${item.max ?? '+∞'}]` })
        continue
      }
      coerced[item.name] = num
    }
    if (typeof item.maxLength === 'number' && typeof coerced[item.name] === 'string' && coerced[item.name].length > item.maxLength) {
      errors.push({ step: label, message: `skill ${skillId}: variable ${item.name} exceeds ${item.maxLength} chars` })
    }
  }
  if (errors.length > 0) return { errors, warnings, steps }

  for (const planStep of skill.plan?.steps ?? []) {
    const rendered = renderSkillVariables(planStep, coerced)
    if (!rendered.ok) {
      errors.push({ step: label, message: `skill ${skillId}: missing variable in plan: $${rendered.missing}` })
      return { errors, warnings, steps }
    }
    // 与 skill-runner 一致：fromY===toY 的有限 swipe 是"跳过该组"调用方语义。
    if (
      rendered.value.cap === 'swipe' &&
      Number.isFinite(rendered.value.args?.fromY) &&
      rendered.value.args.fromY === rendered.value.args.toY
    ) {
      continue
    }
    steps.push(rendered.value)
  }
  if (steps.length === 0) {
    warnings.push({ step: label, message: `skill ${skillId} expanded to zero steps (all swipes skipped)` })
  }
  return { errors, warnings, steps }
}

/** expect/wait_ui 糖 → wait_ui 设备步。 */
function buildWaitUi(body, label) {
  if (!isPlainObject(body)) return { error: 'expect/wait_ui body must be a mapping' }
  const { by, value, matchIndex, timeoutMs } = body
  if (!SELECTOR_KEYS.has(by)) return { error: `selector.by must be one of: ${[...SELECTOR_KEYS].join(', ')}` }
  if (typeof value !== 'string' || value.trim() === '') return { error: 'selector.value must be a non-empty string' }
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000)) {
    return { error: `timeoutMs must be an integer in (0, 60000]: ${timeoutMs}` }
  }
  return {
    step: {
      cap: 'wait_ui',
      args: {
        selector: { by, value, matchIndex: typeof matchIndex === 'number' && Number.isInteger(matchIndex) && matchIndex >= 0 ? matchIndex : 0 },
        timeoutMs: timeoutMs ?? DEFAULT_EXPECT_TIMEOUT_MS,
      },
    },
  }
}
