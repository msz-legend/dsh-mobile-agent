// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * SkillLearningSchema — 自动沉淀用到的数据契约。
 *
 * 只做三件事：
 *   1. 把控制面下发的 instruction / 结果投影成脱敏轨迹（隐私白名单，不做去重判断）；
 *   2. 生成稳定轨迹摘要（用于审计与唯一键之外的指纹比对）；
 *   3. 校验 LLM 输出与新 Skill 记录的结构（形状/长度/敏感信息），
 *      绝不把非法输出"修正"成某个决策——去重与更新/新建全部由 LLM 决定。
 */

import { createHash } from 'node:crypto'

export const LEARNING_SCHEMA_VERSION = 1
export const LEARNING_DECISIONS = Object.freeze(['skip_duplicate', 'update_existing', 'create_new'])
export const MAX_TRACE_ENTRIES = 32
export const MAX_TRACE_STEPS = 64
export const MAX_TRACE_STRING = 240
export const MAX_TRACE_ARRAY = 64
export const MAX_TRACE_DEPTH = 6
export const MAX_SKILL_JSON_BYTES = 32 * 1024
export const REDACTED = '[REDACTED]'

/** 凭证类键：直接丢弃，不进入轨迹。 */
const SENSITIVE_KEY = /(password|passwd|pwd|token|secret|cookie|credential|authorization|验证码|密码|口令|otp|cvv|account_?no|api[_-]?key)/i
/** 自由文本键：保留键名（模型需要知道这里有输入），值一律遮盖。 */
const FREE_TEXT_KEY = /^(text|message|number|title|value|content|body|pagetext|ocrtext|query|keyword|phone|address|intent|summary)$/i

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 递归投影：丢弃敏感键、遮盖自由文本、限制深度/长度/数组规模。
 * @param {unknown} value
 * @param {number} depth
 * @param {string} key
 */
function project(value, depth, key) {
  if (typeof value === 'string') {
    if (FREE_TEXT_KEY.test(key)) return REDACTED
    return value.length > MAX_TRACE_STRING ? value.slice(0, MAX_TRACE_STRING) : value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean' || value === null) return value
  if (value === undefined) return undefined
  if (depth >= MAX_TRACE_DEPTH) return undefined
  if (Array.isArray(value)) {
    const out = []
    for (const item of value.slice(0, MAX_TRACE_ARRAY)) {
      const projected = project(item, depth + 1, key)
      if (projected !== undefined) out.push(projected)
    }
    return out
  }
  if (!isPlainObject(value)) return undefined
  // 选择器：按 resourceId/class/package 定位时值是控件标识，可保留；
  // 按可见文本/描述定位时值可能夹带用户内容（聊天、搜索词），一律遮盖。
  const by = typeof value.by === 'string' ? value.by : ''
  const isSelector = by !== '' && Object.prototype.hasOwnProperty.call(value, 'value')
  const selectorByText = isSelector && (by === 'text' || by === 'description')
  const out = {}
  for (const [childKey, childValue] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(childKey)) continue
    if (isSelector && childKey === 'value' && typeof childValue === 'string') {
      out[childKey] = selectorByText ? REDACTED : childValue.slice(0, MAX_TRACE_STRING)
      continue
    }
    const projected = project(childValue, depth + 1, childKey)
    if (projected !== undefined) out[childKey] = projected
  }
  return out
}

/** 计划投影：只保留 cap / args，步骤数上限 64。 */
function projectPlan(raw) {
  if (!isPlainObject(raw)) return undefined
  const steps = []
  for (const step of Array.isArray(raw.steps) ? raw.steps.slice(0, MAX_TRACE_STEPS) : []) {
    if (!isPlainObject(step) || typeof step.cap !== 'string' || step.cap === '') continue
    const args = project(step.args === undefined ? {} : step.args, 1, 'args')
    steps.push({ cap: step.cap.slice(0, 80), args: isPlainObject(args) ? args : {} })
  }
  if (steps.length === 0) return undefined
  const plan = { steps }
  if (typeof raw.on_failure === 'string') plan.on_failure = raw.on_failure
  if (typeof raw.intent === 'string') plan.intent = REDACTED
  return plan
}

/**
 * 把一次采集（可能来自 phone_control / 原子工具 / run_plan / phone_flow / skill_run）
 * 投影成脱敏轨迹。
 *
 * @param {{entries?: unknown[]}} trace
 * @returns {{schemaVersion:number, entries:object[]}}
 */
export function redactTrace(trace) {
  const source = isPlainObject(trace) && Array.isArray(trace.entries) ? trace.entries : []
  const entries = []
  for (const raw of source.slice(-MAX_TRACE_ENTRIES)) {
    if (!isPlainObject(raw)) continue
    const entry = {}
    if (typeof raw.tool === 'string' && raw.tool !== '') entry.tool = raw.tool.slice(0, 64)
    if (typeof raw.action === 'string' && raw.action !== '') entry.action = raw.action.slice(0, 64)
    if (typeof raw.status === 'string' && raw.status !== '') entry.status = raw.status.slice(0, 32)
    if (typeof raw.errorCode === 'string' && raw.errorCode !== '') entry.errorCode = raw.errorCode.slice(0, 64)
    if (typeof raw.packageName === 'string' && raw.packageName !== '') entry.packageName = raw.packageName.slice(0, 200)
    const payload = project(raw.payload, 0, 'payload')
    if (isPlainObject(payload) && Object.keys(payload).length > 0) entry.payload = payload
    const plan = projectPlan(raw.plan)
    if (plan) entry.plan = plan
    if (entry.action === undefined && entry.plan === undefined) continue
    entries.push(entry)
  }
  return { schemaVersion: LEARNING_SCHEMA_VERSION, entries }
}

/** 稳定序列化：对象键排序，保证同一轨迹的摘要可复现。 */
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** 轨迹摘要（sha256）。只用于审计与变化检测，不参与重复判定。 */
export function traceDigest(trace) {
  return createHash('sha256').update(stableStringify(redactTrace(trace))).digest('hex')
}

/** 只读观察动作：仅作场景证据，不构成"实际操作"。 */
export const READ_ONLY_ACTIONS = Object.freeze(['observe', 'screenshot', 'get_ui_tree', 'get_state', 'wait_ui'])

/** 轨迹是否包含至少一次成功执行的实际操作（只读观察不算）。 */
export function traceHasSuccessfulAction(trace) {
  const entries = redactTrace(trace).entries
  return entries.some((entry) => {
    if (entry.status !== 'ok') return false
    if (entry.plan !== undefined) return entry.plan.steps.some((step) => !READ_ONLY_ACTIONS.includes(step.cap))
    return typeof entry.action === 'string' && entry.action !== '' && !READ_ONLY_ACTIONS.includes(entry.action)
  })
}

const isPlainObjectLocal = isPlainObject

/**
 * 校验 LLM 给出的新 Skill 记录（content_json 契约）。
 * 只检查结构/长度/敏感信息；"是否重复、该更新还是新建" 不在校验范围内。
 */
export function validateLearnedSkill(raw) {
  if (!isPlainObjectLocal(raw)) return { ok: false, error: 'skill must be an object' }
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (title.length < 1 || title.length > 120) return { ok: false, error: 'title must be 1-120 chars' }
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (description.length < 4 || description.length > 2000) return { ok: false, error: 'description must be 4-2000 chars' }
  const pkg = raw.package === null || raw.package === undefined ? null : typeof raw.package === 'string' ? raw.package.trim() : undefined
  if (pkg === undefined) return { ok: false, error: 'package must be a string or null' }
  if (pkg !== null && pkg.length > 200) return { ok: false, error: 'package too long' }

  const scene = isPlainObjectLocal(raw.scene) ? raw.scene : {}
  const sceneSummary = typeof scene.summary === 'string' ? scene.summary.trim() : ''
  if (sceneSummary.length > 600) return { ok: false, error: 'scene.summary too long' }
  const signals = []
  for (const item of Array.isArray(scene.signals) ? scene.signals.slice(0, 12) : []) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '') continue
    if (trimmed.length > 300) return { ok: false, error: 'scene.signals entries must be <= 300 chars' }
    signals.push(trimmed)
  }

  const procedure = []
  const rawProcedure = Array.isArray(raw.procedure) ? raw.procedure : []
  if (rawProcedure.length < 1 || rawProcedure.length > 64) return { ok: false, error: 'procedure must have 1-64 steps' }
  for (const step of rawProcedure) {
    if (!isPlainObjectLocal(step)) return { ok: false, error: 'procedure steps must be objects' }
    const action = typeof step.action === 'string' ? step.action.trim() : ''
    if (action.length < 1 || action.length > 80) return { ok: false, error: 'procedure action must be 1-80 chars' }
    const target = typeof step.target === 'string' ? step.target.trim().slice(0, 300) : ''
    const purpose = typeof step.purpose === 'string' ? step.purpose.trim().slice(0, 300) : ''
    procedure.push({ action, target, purpose })
  }

  const caveats = []
  for (const item of Array.isArray(raw.caveats) ? raw.caveats.slice(0, 12) : []) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '') continue
    if (trimmed.length > 300) return { ok: false, error: 'caveats entries must be <= 300 chars' }
    caveats.push(trimmed)
  }

  const skill = {
    schemaVersion: LEARNING_SCHEMA_VERSION,
    title,
    description,
    package: pkg,
    scene: { summary: sceneSummary, signals },
    procedure,
    caveats,
  }
  if (containsSensitiveText(skill)) return { ok: false, error: 'skill contains sensitive-looking data' }
  const serialized = JSON.stringify(skill)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SKILL_JSON_BYTES) return { ok: false, error: 'skill exceeds 32 KiB' }
  return { ok: true, skill }
}

/** 敏感信息兜底检查：键名命中或明显的凭证文本。 */
function containsSensitiveText(value, key = '') {
  if (typeof value === 'string') {
    if (SENSITIVE_KEY.test(key)) return true
    return /(密码|验证码|口令|password\s*[:：]\s*\S|cvv|银行卡号|api[_-]?key\s*[:：]\s*\S|bearer\s+[a-z0-9._-]{8,})/i.test(value)
  }
  if (Array.isArray(value)) return value.some((item) => containsSensitiveText(item, key))
  if (isPlainObjectLocal(value)) {
    return Object.entries(value).some(([childKey, childValue]) => {
      if (SENSITIVE_KEY.test(childKey)) return true
      return containsSensitiveText(childValue, childKey)
    })
  }
  return false
}

/** 从模型文本里取出 JSON 对象：允许 ```json 围栏，拒绝夹带散文的输出。 */
function extractJsonObject(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '') return null
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed)
  const body = fenced ? fenced[1].trim() : trimmed
  if (!body.startsWith('{') || !body.endsWith('}')) return null
  try {
    const parsed = JSON.parse(body)
    return isPlainObjectLocal(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 解析并校验 LLM 决策输出。
 *
 * 契约：{decision, skillId, reason, skill, confidence}。
 * 任何不合规都返回 {ok:false, code}，绝不猜测或改写决策。
 */
export function parseLearningDecision(text) {
  const parsed = extractJsonObject(text)
  if (parsed === null) return { ok: false, code: 'invalid-json', error: 'model output is not a single JSON object' }
  const decision = parsed.decision
  if (!LEARNING_DECISIONS.includes(decision)) {
    return { ok: false, code: 'invalid-decision', error: `unsupported decision: ${String(decision)}` }
  }
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : ''
  if (reason === '') return { ok: false, code: 'missing-reason', error: 'reason must be a non-empty string' }
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
    ? Math.min(1, Math.max(0, parsed.confidence))
    : null
  const base = { decision, reason: reason.slice(0, 600), confidence }

  if (decision === 'skip_duplicate') {
    return { ok: true, decision: { ...base, skillId: null, skill: null } }
  }
  if (decision === 'update_existing') {
    const skillId = typeof parsed.skillId === 'string' ? parsed.skillId.trim() : ''
    if (skillId === '') return { ok: false, code: 'missing-skill-id', error: 'update_existing requires skillId' }
    if (parsed.skill === null || parsed.skill === undefined) {
      return { ok: false, code: 'missing-skill', error: 'update_existing requires a skill payload' }
    }
    const checked = validateLearnedSkill(parsed.skill)
    if (!checked.ok) return { ok: false, code: 'invalid-skill', error: checked.error }
    return { ok: true, decision: { ...base, skillId, skill: checked.skill } }
  }
  if (parsed.skill === null || parsed.skill === undefined) {
    return { ok: false, code: 'missing-skill', error: 'create_new requires a skill payload' }
  }
  const checked = validateLearnedSkill(parsed.skill)
  if (!checked.ok) return { ok: false, code: 'invalid-skill', error: checked.error }
  return { ok: true, decision: { ...base, skillId: null, skill: checked.skill } }
}
