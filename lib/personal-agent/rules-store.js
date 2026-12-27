// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Personal Agent 规则存储（MVP）。
 * 默认空规则、禁用态；任何规则必须先由用户/管理员显式写入才可能触发。
 * 规则文件只存本机 PC，不随配对下发到手机。
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { SUPPORTED_EVENTS } from './event-envelope.js'
import { validateWorkflow } from './workflow.js'
import { validatePhoneControlAction } from '../phone-control.js'

// MCP 工具名 mcp:<服务 id>:<工具名>。这里只做语法校验，服务与工具是否存在由运行时连接器判定。
const MCP_TOOL_NAME = /^mcp:[a-z0-9][a-z0-9-]{0,31}:[A-Za-z0-9_.-]{1,80}$/

export const DEFAULT_RULES_PATH = join(homedir(), '.dsh', 'dsh-mobile-agent', 'personal-agent-rules.json')

export const SCREEN_STATES = new Set(['on', 'off', 'dozing', 'unknown'])
export const RULE_MODES = new Set(['shadow', 'execute'])
const EVENT_CONTENT_PLACEHOLDER = /\$event\.(title|text)\b/
const CONDITION_KEYS = new Set(['all', 'any', 'not', 'screenState', 'packageName', 'hasContent', 'titleContains', 'kind', 'fromContains'])
const MAX_CONDITION_DEPTH = 3
const MAX_CONDITION_NODES = 16

/**
 * 校验条件树节点：all/any 嵌套，叶子谓词与 v1 字段同名语义。
 * state 是跨递归共享的计数器，保证深度与节点总数有界。
 */
function validateConditionNode(node, state, depth = 0) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return { error: 'invalid-condition-node' }
  if (depth > MAX_CONDITION_DEPTH) return { error: 'condition-too-deep' }
  state.nodes += 1
  if (state.nodes > MAX_CONDITION_NODES) return { error: 'too-many-condition-nodes' }
  const keys = Object.keys(node)
  if (keys.length === 0) return { error: 'empty-condition-node' }
  for (const key of keys) if (!CONDITION_KEYS.has(key)) return { error: 'invalid-condition-key' }
  for (const group of ['all', 'any']) {
    if (node[group] === undefined) continue
    if (!Array.isArray(node[group]) || node[group].length === 0 || node[group].length > 10) {
      return { error: 'invalid-condition-group' }
    }
    for (const child of node[group]) {
      const checked = validateConditionNode(child, state, depth + 1)
      if (checked.error) return checked
    }
  }
  if (node.not !== undefined) {
    // not 只接受一个子节点，避免语义歧义（多个条件的否定请用 all/any 组合）。
    if (!Array.isArray(node.not) || node.not.length !== 1) return { error: 'invalid-condition-not' }
    const checked = validateConditionNode(node.not[0], state, depth + 1)
    if (checked.error) return checked
  }
  if (node.screenState !== undefined && !SCREEN_STATES.has(node.screenState)) return { error: 'invalid-screen-state' }
  if (node.packageName !== undefined && (typeof node.packageName !== 'string' || node.packageName.length === 0)) {
    return { error: 'invalid-condition-package' }
  }
  if (node.hasContent !== undefined) {
    if (typeof node.hasContent !== 'boolean') return { error: 'invalid-has-content' }
    // 外部事件（webhook，含邮件/IM 连接器）同样可以携带 title/text，hasContent 断言其存在。
    if (node.hasContent && state.event !== 'notification_posted' && state.event !== 'webhook') return { error: 'has-content-requires-notification' }
  }
  if (node.titleContains !== undefined) {
    if (typeof node.titleContains !== 'string') return { error: 'invalid-title-contains' }
    if (state.event !== 'notification_posted') return { error: 'title-contains-requires-notification' }
  }
  // payload.kind 是外部事件（webhook/连接器）的类型标签，用于区分同一事件通道里的不同来源。
  if (node.kind !== undefined && (typeof node.kind !== 'string' || node.kind.length === 0 || node.kind.length > 80)) {
    return { error: 'invalid-condition-kind' }
  }
  // fromContains 匹配外部事件的 payload.from（邮件发件人、IM 发送者等），子串语义，只对外部事件有意义。
  if (node.fromContains !== undefined && (typeof node.fromContains !== 'string' || node.fromContains.length === 0 || node.fromContains.length > 120)) {
    return { error: 'invalid-condition-from-contains' }
  }
  return { ok: true }
}

/** 规范化条件树：只保留允许的键，字符串截断。 */
function normalizeConditionNode(node) {
  const out = {}
  if (Array.isArray(node.all)) out.all = node.all.map(normalizeConditionNode)
  if (Array.isArray(node.any)) out.any = node.any.map(normalizeConditionNode)
  if (Array.isArray(node.not)) out.not = node.not.map(normalizeConditionNode)
  if (node.screenState !== undefined) out.screenState = node.screenState
  if (node.packageName !== undefined) out.packageName = node.packageName
  if (node.hasContent !== undefined) out.hasContent = node.hasContent === true
  if (node.titleContains !== undefined) out.titleContains = node.titleContains.slice(0, 120)
  if (node.kind !== undefined) out.kind = node.kind.slice(0, 80)
  if (node.fromContains !== undefined) out.fromContains = node.fromContains.slice(0, 120)
  return out
}

function usesNotificationContent(value) {
  if (typeof value === 'string') return EVENT_CONTENT_PLACEHOLDER.test(value)
  if (Array.isArray(value)) return value.some((item) => usesNotificationContent(item))
  if (value !== null && typeof value === 'object') return Object.values(value).some((item) => usesNotificationContent(item))
  return false
}

/**
 * 校验一条规则。返回 {ok, rule?, error?}。
 * 硬约束：C3 动作、make_call/send_sms、C2 命中包一律不允许写进规则。
 */
export function validateRule(rule) {
  if (rule === null || typeof rule !== 'object' || Array.isArray(rule)) {
    return { ok: false, error: 'rule-must-be-object' }
  }
  const id = typeof rule.id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(rule.id) ? rule.id : ''
  if (id === '') return { ok: false, error: 'invalid-rule-id' }
  // 可读名称（手机端/管理台展示用）：可选，最长 80 字；未提供时沿用 id 展示。
  const name = typeof rule.name === 'string' ? rule.name.trim().slice(0, 80) : ''

  // Schema v2 输入别名：when/do 是 trigger+conditions / action 的等价写法，规范化后统一存旧结构。
  const when = rule.when !== null && typeof rule.when === 'object' && !Array.isArray(rule.when) ? rule.when : null
  const trigger = rule.trigger ?? (when
    ? { event: when.event, packageName: when.packageName, state: when.state }
    : undefined)
  if (
    trigger === null ||
    typeof trigger !== 'object' ||
    (trigger.event !== 'schedule' && trigger.event !== 'webhook' && !SUPPORTED_EVENTS.has(trigger.event))
  ) {
    return { ok: false, error: 'invalid-trigger-event' }
  }
  // 调度触发：间隔或每日时刻，必须显式声明，且没有事件专属字段。
  let schedule
  if (trigger.event === 'schedule') {
    if (trigger.packageName !== undefined || trigger.state !== undefined) {
      return { ok: false, error: 'schedule-trigger-no-event-fields' }
    }
    const spec = trigger.schedule
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) return { ok: false, error: 'invalid-schedule' }
    if (spec.everyMs !== undefined) {
      if (!Number.isFinite(spec.everyMs) || spec.everyMs < 60_000 || spec.everyMs > 7 * 24 * 60 * 60 * 1000) {
        return { ok: false, error: 'invalid-schedule-interval' }
      }
      schedule = { everyMs: Math.floor(spec.everyMs) }
    } else if (typeof spec.at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(spec.at)) {
      schedule = { at: spec.at }
    } else {
      return { ok: false, error: 'invalid-schedule' }
    }
    // 错过触发策略（PRD M3-F3）：停机后错过的点是跳过还是补发，默认 skip。
    if (spec.missPolicy !== undefined) {
      if (spec.missPolicy !== 'skip' && spec.missPolicy !== 'catch-up') {
        return { ok: false, error: 'invalid-schedule-miss-policy' }
      }
      schedule.missPolicy = spec.missPolicy
    }
  }
  const triggerPkg =
    typeof trigger.packageName === 'string' && trigger.packageName.length > 0 ? trigger.packageName : undefined
  // 通知状态：缺省表示只响应新通知（posted），旧规则行为不变。
  const NOTIFICATION_STATES = new Set(['posted', 'removed', 'active'])
  const triggerState = trigger.state
  if (triggerState !== undefined && !NOTIFICATION_STATES.has(triggerState)) {
    return { ok: false, error: 'invalid-trigger-state' }
  }
  if (triggerState !== undefined && trigger.event !== 'notification_posted') {
    return { ok: false, error: 'trigger-state-requires-notification' }
  }

  const conditions = rule.conditions ?? (when
    ? {
        screenState: when.screenState,
        packageAllowlist: when.packageAllowlist,
        hasContent: when.hasContent,
        titleContains: when.titleContains,
        match: when.match,
      }
    : {})
  if (typeof conditions !== 'object' || Array.isArray(conditions)) return { ok: false, error: 'invalid-conditions' }
  const screenState = conditions.screenState
  if (screenState !== undefined && !SCREEN_STATES.has(screenState)) {
    return { ok: false, error: 'invalid-screen-state' }
  }
  const allowlist = Array.isArray(conditions.packageAllowlist) ? conditions.packageAllowlist : []
  if (!allowlist.every((p) => typeof p === 'string' && p.length > 0)) {
    return { ok: false, error: 'invalid-package-allowlist' }
  }
  const hasContent = conditions.hasContent === true
  if (conditions.hasContent !== undefined && typeof conditions.hasContent !== 'boolean') {
    return { ok: false, error: 'invalid-has-content' }
  }
  if (hasContent && trigger.event !== 'notification_posted' && trigger.event !== 'webhook') {
    return { ok: false, error: 'has-content-requires-notification' }
  }
  const titleContains =
    typeof conditions.titleContains === 'string' && conditions.titleContains.length > 0
      ? conditions.titleContains.slice(0, 120)
      : undefined
  if (conditions.titleContains !== undefined && typeof conditions.titleContains !== 'string') {
    return { ok: false, error: 'invalid-title-contains' }
  }
  if (titleContains !== undefined && trigger.event !== 'notification_posted') {
    return { ok: false, error: 'title-contains-requires-notification' }
  }
  const fromContains =
    typeof conditions.fromContains === 'string' && conditions.fromContains.length > 0
      ? conditions.fromContains.slice(0, 120)
      : undefined
  if (conditions.fromContains !== undefined && (typeof conditions.fromContains !== 'string' || conditions.fromContains.length === 0 || conditions.fromContains.length > 120)) {
    return { ok: false, error: 'invalid-condition-from-contains' }
  }
  if (fromContains !== undefined && trigger.event !== 'webhook') {
    return { ok: false, error: 'from-contains-requires-webhook' }
  }
  let count
  if (conditions.count !== undefined) {
    const raw = conditions.count
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid-count' }
    const withinMs = raw.withinMs
    const atLeast = raw.atLeast
    if (!Number.isFinite(withinMs) || withinMs < 1000 || withinMs > 24 * 60 * 60 * 1000) {
      return { ok: false, error: 'invalid-count-window' }
    }
    if (!Number.isInteger(atLeast) || atLeast < 1 || atLeast > 100) {
      return { ok: false, error: 'invalid-count-threshold' }
    }
    count = { withinMs: Math.floor(withinMs), atLeast }
  }
  let timeWindow
  if (conditions.timeWindow !== undefined) {
    const raw = conditions.timeWindow
    const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) || !timeRe.test(raw.from ?? '') || !timeRe.test(raw.to ?? '')) {
      return { ok: false, error: 'invalid-time-window' }
    }
    if (raw.from === raw.to) return { ok: false, error: 'invalid-time-window' }
    timeWindow = { from: raw.from, to: raw.to }
  }
  let match
  if (conditions.match !== undefined) {
    const checked = validateConditionNode(conditions.match, { nodes: 0, event: trigger.event })
    if (checked.error) return { ok: false, error: checked.error }
    match = normalizeConditionNode(conditions.match)
  }

  const action = rule.action ?? rule.do
  if (action === null || typeof action !== 'object' || !['notify', 'plan', 'agent', 'memory', 'webhook', 'skill', 'workflow'].includes(action.type)) {
    return { ok: false, error: 'invalid-action-type' }
  }
  const mode = RULE_MODES.has(rule.mode) ? rule.mode : 'shadow'

  const steps = []
  let prompt
  let systemPrompt
  let maxTokens
  let maxSteps
  let model
  let outputSchema
  let text
  let sensitivity
  let url
  let webhookBody
  let skillId
  let workflow
  const tools = []
  if (action.type === 'agent') {
    prompt = typeof action.prompt === 'string' ? action.prompt.trim() : ''
    if (prompt === '' || prompt.length > 4000) return { ok: false, error: 'invalid-agent-prompt' }
    // 规则级系统提示（PRD M4-F7）：只追加在内置系统约束之后，不能替换安全边界。
    if (action.systemPrompt !== undefined) {
      const candidate = typeof action.systemPrompt === 'string' ? action.systemPrompt.trim() : ''
      if (candidate === '' || candidate.length > 2000) return { ok: false, error: 'invalid-agent-system-prompt' }
      systemPrompt = candidate
    }
    if (action.maxTokens !== undefined) {
      if (!Number.isFinite(action.maxTokens) || action.maxTokens <= 0 || action.maxTokens > 8000) {
        return { ok: false, error: 'invalid-agent-max-tokens' }
      }
      maxTokens = Math.floor(action.maxTokens)
    }
    if (action.maxSteps !== undefined) {
      if (!Number.isFinite(action.maxSteps) || action.maxSteps < 1 || action.maxSteps > 8) {
        return { ok: false, error: 'invalid-agent-max-steps' }
      }
      maxSteps = Math.floor(action.maxSteps)
    }
    // 规则级模型选择（M4-F6 P1 路由的最小形态）：只接受 provider + model 两个非空字符串。
    if (action.model !== undefined) {
      const candidate = action.model
      if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
        return { ok: false, error: 'invalid-agent-model' }
      }
      const provider = typeof candidate.provider === 'string' ? candidate.provider.trim() : ''
      const name = typeof candidate.model === 'string' ? candidate.model.trim() : ''
      if (provider === '' || provider.length > 80 || name === '' || name.length > 120) {
        return { ok: false, error: 'invalid-agent-model' }
      }
      model = { provider, model: name }
    }
    // 可选输出 Schema：模型结果要能被后续动作可靠消费，校验失败会在运行时重试。
    if (action.outputSchema !== undefined) {
      if (action.outputSchema === null || typeof action.outputSchema !== 'object' || Array.isArray(action.outputSchema)) {
        return { ok: false, error: 'invalid-output-schema' }
      }
      if (JSON.stringify(action.outputSchema).length > 8000) return { ok: false, error: 'invalid-output-schema' }
      outputSchema = action.outputSchema
    }
    // 可选工具白名单：规则级授权的最小来源，执行时仍要过 AutomationGrant 与审批。
    if (action.tools !== undefined) {
      if (!Array.isArray(action.tools) || action.tools.length > 20) return { ok: false, error: 'invalid-agent-tools' }
      for (const tool of action.tools) {
        const name = typeof tool === 'string' ? tool.trim() : ''
        if (name === '') return { ok: false, error: 'invalid-agent-tool' }
        if (name.startsWith('mcp:')) {
          if (!MCP_TOOL_NAME.test(name)) return { ok: false, error: 'invalid-agent-tool' }
          if (!tools.includes(name)) tools.push(name)
          continue
        }
        // 技能 id 也可以作为工具：模型请求后只拿到步骤配方，实际动作仍受白名单约束。
        if (/^skill-[a-f0-9]{16}$/.test(name)) {
          if (!tools.includes(name)) tools.push(name)
          continue
        }
        const checked = validatePhoneControlAction({ action: name })
        if (!checked.ok) return { ok: false, error: `blocked-cap:${checked.error}` }
        if (name === 'make_call' || name === 'send_sms') return { ok: false, error: 'blocked-cap:standing-constraint' }
        if (!tools.includes(name)) tools.push(name)
      }
    }
  }
  if (action.type === 'plan') {
    if (!Array.isArray(action.steps) || action.steps.length === 0 || action.steps.length > 16) {
      return { ok: false, error: 'invalid-plan-steps' }
    }
    for (const step of action.steps) {
      if (step === null || typeof step !== 'object') return { ok: false, error: 'invalid-step' }
      const cap = typeof step.cap === 'string' ? step.cap.trim() : ''
      // C3 硬拦截：复用现有 phone-control 校验层，规则不能覆盖。
      const checked = validatePhoneControlAction({ action: cap })
      if (!checked.ok) return { ok: false, error: `blocked-cap:${checked.error}` }
      // 用户长期约束：不真实通话 / 不发真实短信。
      if (cap === 'make_call' || cap === 'send_sms') return { ok: false, error: 'blocked-cap:standing-constraint' }
      steps.push({ cap, args: step.args !== null && typeof step.args === 'object' ? step.args : {} })
    }
  }
  if (action.type === 'memory') {
    text = typeof action.text === 'string' ? action.text.trim() : ''
    if (text === '' || text.length > 2000) return { ok: false, error: 'invalid-memory-text' }
    if (action.sensitivity !== undefined) {
      if (!['metadata', 'content', 'sensitive'].includes(action.sensitivity)) {
        return { ok: false, error: 'invalid-memory-sensitivity' }
      }
      sensitivity = action.sensitivity
    }
  }
  if (action.type === 'webhook') {
    url = typeof action.url === 'string' ? action.url.trim() : ''
    if (url === '' || url.length > 2000) return { ok: false, error: 'invalid-webhook-url' }
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      return { ok: false, error: 'invalid-webhook-url' }
    }
    if (parsed.protocol !== 'https:') return { ok: false, error: 'webhook-requires-https' }
    if (parsed.username !== '' || parsed.password !== '') return { ok: false, error: 'webhook-url-credentials' }
    if (action.body !== undefined) {
      if (JSON.stringify(action.body).length > 4000) return { ok: false, error: 'invalid-webhook-body' }
      webhookBody = action.body
    }
  }
  if (action.type === 'skill') {
    skillId = typeof action.skillId === 'string' ? action.skillId.trim() : ''
    if (!/^skill-[a-f0-9]{16}$/.test(skillId)) return { ok: false, error: 'invalid-skill-id' }
  }
  if (action.type === 'workflow') {
    // 确定性工作流（PRD M4-F8）：入库前先过纯函数校验，只存合法定义。
    const checked = validateWorkflow(action.workflow)
    if (!checked.ok) return { ok: false, error: 'invalid-workflow', detail: checked.errors.slice(0, 4) }
    workflow = action.workflow
  }

  const cooldownMs = Number.isFinite(rule.cooldownMs) && rule.cooldownMs >= 0 ? rule.cooldownMs : 60_000
  if (cooldownMs > 24 * 60 * 60 * 1000) return { ok: false, error: 'cooldown-too-long' }
  // 规则优先级：数值越大越先执行，同优先级按 id 稳定排序。
  let priority = 0
  if (rule.priority !== undefined) {
    if (!Number.isInteger(rule.priority) || rule.priority < -100 || rule.priority > 100) {
      return { ok: false, error: 'invalid-priority' }
    }
    priority = rule.priority
  }
  // 规则生效区间：ISO 8601 时间点；未声明表示长期有效。
  let validFrom
  let validTo
  const isoTime = (value) => typeof value === 'string' && value.length <= 40 && Number.isFinite(Date.parse(value))
  if (rule.validFrom !== undefined) {
    if (!isoTime(rule.validFrom)) return { ok: false, error: 'invalid-valid-from' }
    validFrom = new Date(Date.parse(rule.validFrom)).toISOString()
  }
  if (rule.validTo !== undefined) {
    if (!isoTime(rule.validTo)) return { ok: false, error: 'invalid-valid-to' }
    validTo = new Date(Date.parse(rule.validTo)).toISOString()
  }
  if (validFrom !== undefined && validTo !== undefined && Date.parse(validFrom) > Date.parse(validTo)) {
    return { ok: false, error: 'invalid-valid-range' }
  }
  // 事件序列条件：在指定时间窗内按顺序出现若干事件类型（例如通知后切到前台 App）。
  let sequence
  if (conditions.sequence !== undefined) {
    const seq = conditions.sequence
    if (!seq || typeof seq !== 'object' || Array.isArray(seq)) return { ok: false, error: 'invalid-sequence' }
    if (!Number.isFinite(seq.withinMs) || seq.withinMs < 1_000 || seq.withinMs > 86_400_000) {
      return { ok: false, error: 'invalid-sequence-window' }
    }
    if (!Array.isArray(seq.steps) || seq.steps.length < 2 || seq.steps.length > 6
      || seq.steps.some((step) => !SUPPORTED_EVENTS.has(step) && step !== 'webhook')) {
      return { ok: false, error: 'invalid-sequence-steps' }
    }
    sequence = { withinMs: Math.floor(seq.withinMs), steps: [...seq.steps] }
  }

  if (usesNotificationContent({ title: action.title, body: action.body, steps, prompt, text, webhookBody }) && !hasContent) {
    return { ok: false, error: 'content-placeholders-require-has-content' }
  }

  return {
    ok: true,
    rule: {
      id,
      ...(name === '' ? {} : { name }),
      version: 2,
      enabled: rule.enabled !== false,
      mode,
      trigger: { event: trigger.event, packageName: triggerPkg, state: triggerState, schedule },
      conditions: {
        screenState,
        packageAllowlist: allowlist,
        hasContent,
        titleContains,
        fromContains,
        count,
        timeWindow,
        match,
        sequence,
      },
      action: {
        type: action.type,
        steps,
        prompt,
        systemPrompt,
        maxTokens,
        maxSteps,
        model,
        outputSchema,
        tools,
        text,
        sensitivity,
        url,
        webhookBody,
        skillId,
        workflow,
        title: typeof action.title === 'string' ? action.title.slice(0, 120) : undefined,
        body: typeof action.body === 'string' ? action.body.slice(0, 400) : undefined,
      },
      cooldownMs,
      priority,
      validFrom,
      validTo,
    },
  }
}

export function createRulesStore({ filePath = DEFAULT_RULES_PATH, log = () => {} } = {}) {
  let rules = []
  let loaded = false

  const persist = async () => {
    await mkdir(dirname(filePath), { recursive: true })
    const body = JSON.stringify({ version: 1, rules }, null, 2) + '\n'
    await writeFile(filePath, body, 'utf8')
  }

  const load = async () => {
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8'))
        const candidates = Array.isArray(parsed?.rules) ? parsed.rules : []
        rules = []
        for (const candidate of candidates) {
          const checked = validateRule(candidate)
          if (!checked.ok) {
            log(`personal-agent: skip invalid rule: ${checked.error}`)
            continue
          }
          rules.push(checked.rule)
        }
      } catch (error) {
        log(`personal-agent: rules load failed, starting empty: ${error?.message ?? error}`)
        rules = []
      }
    } else {
      await persist()
    }
    loaded = true
    return rules
  }

  const ensureLoaded = async () => {
    if (!loaded) await load()
  }

  return {
    filePath,
    load,
    async list() {
      await ensureLoaded()
      return rules.map((rule) => ({ ...rule }))
    },
    async listEnabled() {
      await ensureLoaded()
      return rules.filter((rule) => rule.enabled).map((rule) => ({ ...rule }))
    },
    // 同步读取已加载的规则（不含未加载时的读盘）：供同步构建手机端状态快照使用。
    peek() {
      return loaded ? rules.map((rule) => ({ ...rule })) : []
    },
    async upsert(rule) {
      await ensureLoaded()
      const checked = validateRule(rule)
      if (!checked.ok) return checked
      const index = rules.findIndex((item) => item.id === checked.rule.id)
      if (index >= 0) rules[index] = checked.rule
      else rules.push(checked.rule)
      await persist()
      return { ok: true, rule: { ...checked.rule } }
    },
    async remove(id) {
      await ensureLoaded()
      const before = rules.length
      rules = rules.filter((rule) => rule.id !== id)
      if (rules.length !== before) await persist()
      return before - rules.length
    },
  }
}
