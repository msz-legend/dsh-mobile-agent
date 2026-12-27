// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Personal Agent 规则引擎（MVP）。
 *
 * 原则：
 * 1. 只消费已归一化的元数据事件，不接触通知正文/窗口文本/截图。
 * 2. 每次匹配都做 C2（页面/包名）与 C3（能力）复核，规则不能绕过现有护栏。
 * 3. 默认 shadow：只产出决策，不执行；execute 需要显式写进规则。
 * 4. 熄屏/Doze 下把依赖屏幕的步骤排队，等屏幕亮起再放；绝不自动解锁。
 */

import { normalizeDeviceEvent } from './event-envelope.js'
import { createActionRegistry } from './action-registry.js'
import { createWorkflowEngine, validateWorkflow } from './workflow.js'
import { checkPageAllowed } from '../blocklist-guard.js'
import { validatePhoneControlAction } from '../phone-control.js'

/**
 * 依赖可见 UI / 注入手势的能力，熄屏时必须延后。
 * 注意 capability id 必须与 CapabilityCatalog.kt 保持一致；
 * selector 版 tap 走 AccessibilityNodeInfo.performAction，不属于坐标手势，不在此集合。
 */
export const SCREEN_DEPENDENT_CAPS = new Set([
  'swipe',
  'screenshot',
  'observe',
  'get_ui_tree',
  'wait_ui',
])

/** 延迟队列最长保留 5 分钟；过期的通知类任务不再放行，避免解锁后补做陈旧动作。 */
export const DEFAULT_MAX_DEFERRED_AGE_MS = 5 * 60 * 1000

export function stepRequiresDisplay(step) {
  if (step === null || typeof step !== 'object' || typeof step.cap !== 'string') return false
  if (SCREEN_DEPENDENT_CAPS.has(step.cap)) return true
  // 坐标手势走 dispatchGesture / InputDispatcher；selector 走 performAction。
  if (step.cap === 'tap') {
    const args = step.args !== null && typeof step.args === 'object' ? step.args : {}
    return args.x !== undefined && args.y !== undefined
  }
  return false
}

const isOff = (state) => state === 'off' || state === 'dozing'

/**
 * 把规则里形如 "$event.title" 的占位符替换为本条事件的字段值。
 * 只在白名单通知上产生 title/text（见 event-envelope.js），避免错误包泄漏正文。
 * 这里不做 shell/JS 求值，只做字面字符串替换。
 */
const EVENT_PLACEHOLDER = /\$event\.([A-Za-z_][A-Za-z0-9_]*)/g

/**
 * 占位符替换的转义（PRD M4-F7 防模板注入）：事件正文是不可信数据，替换进
 * 指令模板前先压掉换行与控制字符、把尖括号换成全角，避免伪造数据块边界或
 * 换行新指令；长度上限防止单条事件撑爆模板。
 */
const INTERPOLATE_MAX = 500

function sanitizeInterpolated(value) {
  const text = String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return text.length > INTERPOLATE_MAX ? `${text.slice(0, INTERPOLATE_MAX)}…` : text
}

function renderTemplate(value, env) {
  if (typeof value === 'string') {
    return value.replace(EVENT_PLACEHOLDER, (match, key) => {
      const candidate = env.payload?.[key]
      if (typeof candidate === 'string' || typeof candidate === 'number') return sanitizeInterpolated(candidate)
      return match
    })
  }
  if (Array.isArray(value)) return value.map((item) => renderTemplate(item, env))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = renderTemplate(item, env)
    return out
  }
  return value
}

function conditionNodeMatches(node, env, screenState) {
  if (node === null || typeof node !== 'object') return true
  if (Array.isArray(node.all)) {
    for (const child of node.all) if (!conditionNodeMatches(child, env, screenState)) return false
  }
  if (Array.isArray(node.any) && node.any.length > 0) {
    if (!node.any.some((child) => conditionNodeMatches(child, env, screenState))) return false
  }
  if (Array.isArray(node.not) && node.not.length > 0) {
    if (conditionNodeMatches(node.not[0], env, screenState)) return false
  }
  if (node.screenState !== undefined && node.screenState !== screenState) return false
  if (node.packageName !== undefined && env.payload.packageName !== node.packageName) return false
  if (node.hasContent === true) {
    if (env.event !== 'notification_posted' && env.event !== 'webhook') return false
    if (typeof env.payload.title !== 'string' && typeof env.payload.text !== 'string') return false
  }
  if (typeof node.titleContains === 'string' && node.titleContains.length > 0) {
    if (env.event !== 'notification_posted') return false
    if (typeof env.payload.title !== 'string' || !env.payload.title.includes(node.titleContains)) return false
  }
  if (typeof node.kind === 'string' && node.kind.length > 0) {
    if (env.payload.kind !== node.kind) return false
  }
  if (typeof node.fromContains === 'string' && node.fromContains.length > 0) {
    if (typeof env.payload.from !== 'string' || !env.payload.from.includes(node.fromContains)) return false
  }
  return true
}

function eventMatches(rule, env, screenState) {
  if (rule.trigger.event !== env.event) return false
  // 调度事件是规则专属的：只允许触发产生它的那条规则。
  if (env.event === 'schedule' && env.payload?.ruleId !== rule.id) return false
  const wantedPkg = rule.trigger.packageName
  if (wantedPkg !== undefined && env.payload.packageName !== wantedPkg) return false
  // 通知状态：规则显式声明则精确匹配；未声明时只响应新通知，
  // 不让旧规则被 removed/active 这类状态变更触发。
  if (env.event === 'notification_posted') {
    const wantedState = rule.trigger.state
    if (wantedState !== undefined) {
      if (env.payload.state !== wantedState) return false
    } else if (env.payload.state !== undefined && env.payload.state !== 'posted') {
      return false
    }
  }
  const allowlist = rule.conditions.packageAllowlist
  if (Array.isArray(allowlist) && allowlist.length > 0) {
    const pkg = env.payload.packageName
    if (pkg === undefined || !allowlist.includes(pkg)) return false
  }
  // 显式声明需要正文的规则，只在事件信封确实保留了 title/text 时才匹配。
  // 正文只在通知白名单包上存在，避免占位符被渲染成字面量或错误包的文本。
  if (rule.conditions.hasContent === true) {
    if (env.event !== 'notification_posted' && env.event !== 'webhook') return false
    if (typeof env.payload.title !== 'string' && typeof env.payload.text !== 'string') return false
  }
  const titleContains = rule.conditions.titleContains
  if (typeof titleContains === 'string' && titleContains.length > 0) {
    if (env.event !== 'notification_posted') return false
    if (typeof env.payload.title !== 'string' || !env.payload.title.includes(titleContains)) return false
  }
  const fromContains = rule.conditions.fromContains
  if (typeof fromContains === 'string' && fromContains.length > 0) {
    if (typeof env.payload.from !== 'string' || !env.payload.from.includes(fromContains)) return false
  }
  if (!conditionNodeMatches(rule.conditions.match, env, screenState)) return false
  return true
}

/**
 * 决策解释（M8-F2）：逐项列出规则条件与触发字段的判定结果，供活动时间线与试算界面展示。
 * 纯函数，不读可变状态；动态条件（次数/序列/冷却）由调用方结合状态补充。
 */
export function explainRuleConditions(rule, env, screenState = 'unknown', now = Date.now) {
  const conditions = rule.conditions ?? {}
  const entries = []
  const add = (name, passed, detail = '') => entries.push({ name, passed, detail })
  add('trigger.event', rule.trigger?.event === env.event, `期望 ${rule.trigger?.event ?? ''}，实际 ${env.event}`)
  if (rule.trigger?.packageName !== undefined) {
    add('trigger.packageName', env.payload?.packageName === rule.trigger.packageName, `期望 ${rule.trigger.packageName}`)
  }
  if (rule.trigger?.state !== undefined) {
    add('trigger.state', env.payload?.state === rule.trigger.state, `期望 ${rule.trigger.state}`)
  }
  if (Array.isArray(conditions.packageAllowlist) && conditions.packageAllowlist.length > 0) {
    add('packageAllowlist', conditions.packageAllowlist.includes(env.payload?.packageName), conditions.packageAllowlist.join(','))
  }
  if (conditions.hasContent === true) {
    const passed = (env.event === 'notification_posted' || env.event === 'webhook')
      && (typeof env.payload?.title === 'string' || typeof env.payload?.text === 'string')
    add('hasContent', passed, '需要事件保留标题或正文')
  }
  if (typeof conditions.titleContains === 'string' && conditions.titleContains.length > 0) {
    const passed = env.event === 'notification_posted' && typeof env.payload?.title === 'string'
      && env.payload.title.includes(conditions.titleContains)
    add('titleContains', passed, `包含「${conditions.titleContains}」`)
  }
  if (typeof conditions.fromContains === 'string' && conditions.fromContains.length > 0) {
    const passed = typeof env.payload?.from === 'string' && env.payload.from.includes(conditions.fromContains)
    add('fromContains', passed, `发件人包含「${conditions.fromContains}」，实际 ${env.payload?.from ?? ''}`)
  }
  if (conditions.screenState !== undefined) {
    add('screenState', screenState === conditions.screenState, `期望 ${conditions.screenState}，实际 ${screenState}`)
  }
  if (conditions.match !== undefined) {
    add('match', conditionNodeMatches(conditions.match, env, screenState), '条件树')
  }
  if (rule.validFrom !== undefined) {
    add('validFrom', Date.parse(rule.validFrom) <= now(), rule.validFrom)
  }
  if (rule.validTo !== undefined) {
    add('validTo', now() <= Date.parse(rule.validTo), rule.validTo)
  }
  if (conditions.count !== undefined) add('count', null, `窗口 ${conditions.count.withinMs}ms 内至少 ${conditions.count.atLeast} 次`)
  if (conditions.timeWindow !== undefined) add('timeWindow', null, `${conditions.timeWindow.from}-${conditions.timeWindow.to}`)
  if (conditions.sequence !== undefined) add('sequence', null, conditions.sequence.steps.join(' → '))
  return entries
}

export function createRuleEngine({
  rulesStore,
  log = () => {},
  notify = async () => {},
  executePlan = async () => ({}),
  isPaused = () => false,
  rateLimiter = null,
  enqueueAgent = async () => ({ queued: false }),
  recordMemory = async () => ({ saved: false }),
  sendWebhook = async () => ({}),
  resolveSkill = async () => null,
  workflowExecute = null,
  actions = undefined,
  cooldownStore = null,
  now = Date.now,
  sourceId = 'local',
  maxDeferredAgeMs = DEFAULT_MAX_DEFERRED_AGE_MS,
} = {}) {
  const lastFired = new Map()
  const deferred = []
  // 复合计数条件的内存命中历史：按规则保留时间窗内的触发时刻（有界，重启清零）。
  const hitHistory = new Map()
  // 屏幕状态按事件发生时间取最新：乱序到达的旧事件不能覆盖较新的状态。
  let lastScreenAt = Number.NEGATIVE_INFINITY
  const countHit = (ruleId, withinMs) => {
    const at = now()
    const hits = (hitHistory.get(ruleId) ?? []).filter((t) => at - t < withinMs)
    hits.push(at)
    if (hits.length > 200) hits.splice(0, hits.length - 200)
    hitHistory.set(ruleId, hits)
    return hits.length
  }
  const currentHits = (ruleId, withinMs) => (hitHistory.get(ruleId) ?? []).filter((t) => now() - t < withinMs).length
  // 事件序列条件的按规则内存历史（有界，重启清零），记录每个到达的事件类型。
  const seqHistory = new Map()
  const recordSequenceEvent = (ruleId, env) => {
    const at = now()
    const items = seqHistory.get(ruleId) ?? []
    items.push({ event: env.event, at })
    if (items.length > 50) items.splice(0, items.length - 50)
    seqHistory.set(ruleId, items)
  }
  const sequenceSatisfied = (ruleId, spec) => {
    const items = seqHistory.get(ruleId) ?? []
    const steps = spec.steps
    let idx = items.length - 1
    let prevAt = Number.POSITIVE_INFINITY
    for (let s = steps.length - 1; s >= 0; s--) {
      while (idx >= 0 && items[idx].event !== steps[s]) idx--
      if (idx < 0) return false
      if (s < steps.length - 1 && prevAt - items[idx].at > spec.withinMs) return false
      prevAt = items[idx].at
      idx--
    }
    return true
  }
  // 时间窗条件（本地时区）：from <= to 为同日区间，否则跨越午夜。
  const inTimeWindow = (window) => {
    if (window === undefined) return true
    const date = new Date(now())
    const minutes = date.getHours() * 60 + date.getMinutes()
    const toMinutes = (value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
    const from = toMinutes(window.from)
    const to = toMinutes(window.to)
    return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to
  }
  // 规则生效区间（validFrom/validTo）：边界时刻包含；解析失败按未生效处理（fail-closed）。
  const inValidityRange = (rule) => {
    const at = now()
    if (rule.validFrom !== undefined) {
      const from = Date.parse(rule.validFrom)
      if (!Number.isFinite(from) || at < from) return false
    }
    if (rule.validTo !== undefined) {
      const to = Date.parse(rule.validTo)
      if (!Number.isFinite(to) || at > to) return false
    }
    return true
  }
  let latestScreenState = 'unknown'
  // 决策留痕：给 PC 端「最近决策」用。只在内存里保留最近 50 条，
  // 不落盘、不广播正文，避免把通知内容留在磁盘上。
  const recentDecisions = []
  const DECISION_LIMIT = 50

  const emitDecision = async (decision) => {
    const entry = { at: now(), ...decision }
    recentDecisions.push(entry)
    if (recentDecisions.length > DECISION_LIMIT) recentDecisions.splice(0, recentDecisions.length - DECISION_LIMIT)
    try {
      await notify({ type: 'personal-agent', ...decision })
    } catch (error) {
      log(`personal-agent: notify failed: ${error?.message ?? error}`)
    }
  }

  const builtinNotify = async ({ rule, env, decisions, emit }) => {
    const decision = {
      ruleId: rule.id,
      outcome: 'notified',
      event: env.event,
      title: renderTemplate(rule.action.title ?? rule.id, env),
      body: renderTemplate(rule.action.body ?? '', env),
    }
    decisions.push(decision)
    await emit(decision)
  }

  // 模型任务：规则只负责判定与入队，真正的模型调用由持久化 worker 执行，
  // 事件处理路径不被模型延迟拖住，重启后任务仍可恢复。
  const builtinAgent = async ({ rule, env, decisions, emit }) => {
    const prompt = renderTemplate(rule.action.prompt ?? '', env)
    if (rule.mode === 'shadow') {
      const decision = { ruleId: rule.id, outcome: 'shadow', action: 'agent', promptPreview: prompt.slice(0, 200) }
      decisions.push(decision)
      await emit(decision)
      return
    }
    try {
      const queued = await enqueueAgent({ rule, env, prompt })
      const decision = {
        ruleId: rule.id,
        outcome: queued?.queued === false ? 'enqueue-failed' : 'agent-queued',
        jobId: queued?.id,
        reason: queued?.queued === false ? (queued.reason ?? queued.error ?? 'unknown') : undefined,
      }
      decisions.push(decision)
      await emit(decision)
    } catch (error) {
      const decision = { ruleId: rule.id, outcome: 'enqueue-failed', error: error?.message ?? String(error) }
      decisions.push(decision)
      await emit(decision)
    }
  }

  const builtinPhonePlan = async ({ rule, env, decisions, emit, screenState, deferred, steps: stepsOverride = null, planExtra = {} }) => {
    // execute 分支：再过一次 C3，防止规则文件被手工篡改。
    const steps = []
    let blockedReason = null
    for (const step of stepsOverride ?? rule.action.steps) {
      const checked = validatePhoneControlAction({ action: step.cap })
      if (!checked.ok) {
        blockedReason = checked.error
        break
      }
      if (step.cap === 'make_call' || step.cap === 'send_sms') {
        blockedReason = 'standing-constraint'
        break
      }
      steps.push({ cap: step.cap, args: renderTemplate(step.args ?? {}, env) })
    }
    if (blockedReason !== null) {
      const decision = { ruleId: rule.id, outcome: 'blocked', reason: `c3:${blockedReason}` }
      decisions.push(decision)
      await emit(decision)
      return
    }

    if (isOff(screenState) && steps.some(stepRequiresDisplay)) {
      deferred.push({ ruleId: rule.id, event: env, steps, createdAt: now() })
      const decision = {
        ruleId: rule.id,
        outcome: 'deferred-screen-off',
        screenState,
        stepCaps: steps.map((step) => step.cap),
      }
      decisions.push(decision)
      await emit(decision)
      return
    }

    if (rule.mode === 'shadow') {
      const decision = { ruleId: rule.id, outcome: 'shadow', steps }
      decisions.push({ ruleId: rule.id, outcome: 'shadow' })
      await emit(decision)
      return
    }

    const plan = {
      instructions: steps,
      source: 'personal-agent',
      ruleId: rule.id,
      event: env,
      ...planExtra,
    }
    try {
      const result = await executePlan(plan)
      // planRunner.run() 的失败契约是返回 {status:'error',error} 而不是抛异常；
      // 只有真的成功（status:'ok' 或遗留 mock 的无 status 返回值）才记 executed。
      if (result && result.status === 'error') {
        decisions.push({
          ruleId: rule.id,
          outcome: 'execute-failed',
          error: result.error?.code ?? result.error?.message ?? String(result.error ?? 'plan failed'),
        })
      } else {
        decisions.push({ ruleId: rule.id, outcome: 'executed' })
      }
    } catch (error) {
      decisions.push({ ruleId: rule.id, outcome: 'execute-failed', error: error?.message ?? String(error) })
    }
  }

  // 规则写记忆（PRD M6-F1 的 write_memory 动作）：只追加可检索的 Episode，不改长期资料。
  const builtinMemory = async ({ rule, env, decisions, emit }) => {
    const text = renderTemplate(rule.action.text ?? '', env)
    if (rule.mode === 'shadow') {
      const decision = { ruleId: rule.id, outcome: 'shadow', action: 'memory', textPreview: text.slice(0, 200) }
      decisions.push(decision)
      await emit(decision)
      return
    }
    try {
      const saved = await recordMemory({ rule, env, text })
      const decision = {
        ruleId: rule.id,
        outcome: saved?.saved === false ? 'memory-failed' : 'memory-written',
        episodeId: saved?.episodeId,
      }
      decisions.push(decision)
      await emit(decision)
    } catch (error) {
      const decision = { ruleId: rule.id, outcome: 'memory-failed', error: error?.message ?? String(error) }
      decisions.push(decision)
      await emit(decision)
    }
  }

  // 出站 webhook（PRD M6-F1）：URL 在规则里是静态的，只有 body 允许模板；真实发送前还要过公网地址校验。
  const builtinWebhook = async ({ rule, env, decisions, emit }) => {
    const body = renderTemplate(rule.action.webhookBody ?? {}, env)
    if (rule.mode === 'shadow') {
      const decision = { ruleId: rule.id, outcome: 'shadow', action: 'webhook', url: rule.action.url }
      decisions.push(decision)
      await emit(decision)
      return
    }
    try {
      const result = await sendWebhook({ rule, env, body, idempotencyKey: `${rule.id}:${env.dedupeKey}` })
      const decision = { ruleId: rule.id, outcome: 'webhook-sent', status: result?.status }
      decisions.push(decision)
      await emit(decision)
    } catch (error) {
      const decision = { ruleId: rule.id, outcome: 'webhook-failed', error: error?.code ?? error?.message ?? String(error) }
      decisions.push(decision)
      await emit(decision)
    }
  }

  // 技能动作（PRD M5）：只执行 verified 的步骤配方，复用计划路径的 C3 复核、熄屏延迟与逐次审批。
  const builtinSkill = async (context) => {
    const { rule, decisions, emit } = context
    const skill = await resolveSkill(rule.action.skillId)
    if (skill === null || skill === undefined || skill.status !== 'verified') {
      const decision = { ruleId: rule.id, outcome: 'skill-unavailable', skillId: rule.action.skillId }
      decisions.push(decision)
      await emit(decision)
      return
    }
    await builtinPhonePlan({ ...context, steps: skill.steps, planExtra: { skillId: skill.id } })
  }

  // 确定性工作流（PRD M4-F8）：分支/循环/子任务的可控编排。每个动作步骤经
  // workflowExecute（调用方注入，通常包装 ActionExecutor/计划路径）执行，
  // 继承授权、审批与 C2/C3 复核；引擎自身只做确定性控制流，无副作用出口。
  const workflowEngine = createWorkflowEngine({
    executeStep: async ({ action, args, event, rule: wfRule, signal }) => {
      if (typeof workflowExecute !== 'function') throw Object.assign(new Error('workflow-execute-unavailable'), { code: 'workflow-execute-unavailable' })
      // 模板渲染在引擎外层：$event.* 占位符只在这里解引用，且带注入转义。
      return workflowExecute({ rule: wfRule, event, action, args: renderTemplate(args, event), signal })
    },
  })

  const builtinWorkflow = async ({ rule, env, decisions, emit }) => {
    const checked = validateWorkflow(rule.action.workflow)
    if (!checked.ok) {
      const decision = { ruleId: rule.id, outcome: 'workflow-invalid', errors: checked.errors.slice(0, 4) }
      decisions.push(decision)
      await emit(decision)
      return
    }
    if (rule.mode === 'shadow') {
      const decision = { ruleId: rule.id, outcome: 'shadow', action: 'workflow', steps: rule.action.workflow.steps?.length ?? 0 }
      decisions.push(decision)
      await emit(decision)
      return
    }
    try {
      const result = await workflowEngine.run(rule.action.workflow, { event: env, rule })
      const decision = {
        ruleId: rule.id,
        outcome:
          result.status === 'succeeded'
            ? 'workflow-completed'
            : result.status === 'stopped'
              ? 'workflow-stopped'
              : 'workflow-failed',
        reason: result.reason ?? undefined,
        executedSteps: result.executedSteps,
        error: result.status === 'failed' ? result.error : undefined,
      }
      decisions.push(decision)
      await emit(decision)
    } catch (error) {
      const decision = { ruleId: rule.id, outcome: 'workflow-failed', error: error?.code ?? error?.message ?? String(error) }
      decisions.push(decision)
      await emit(decision)
    }
  }

  // 动作注册表：内置三种，调用方可以覆盖或追加（PRD M6-F1 / M10-F1）。
  const actionRegistry = createActionRegistry({
    notify: builtinNotify,
    agent: builtinAgent,
    plan: builtinPhonePlan,
    memory: builtinMemory,
    webhook: builtinWebhook,
    skill: builtinSkill,
    workflow: builtinWorkflow,
  })
  if (actions !== undefined) {
    const entries = typeof actions.entries === 'function' ? actions.entries() : Object.entries(actions)
    for (const [name, handler] of entries) actionRegistry.set(name, handler)
  }

  /**
   * 处理已归一化的 v2 信封。拆出来是为了让上层（personal-agent 门面）
   * 先落库、再触发规则，ACK 才有「持久化之后」的语义。
   */
  const handleEnvelope = async (env) => {
    if (env.event === 'screen_state') {
      const at = Date.parse(env.occurredAt ?? '')
      const timestamp = Number.isFinite(at) ? at : Number.POSITIVE_INFINITY
      if (timestamp >= lastScreenAt) {
        latestScreenState = env.payload.state
        lastScreenAt = timestamp
      }
    }

    const decisions = []
    // 优先级高的规则先执行；同优先级按 id 稳定排序，保证行为可复现。
    const rules = (await rulesStore.listEnabled())
      .slice()
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || String(a.id).localeCompare(String(b.id)))

    for (const rule of rules) {
      if (rule.conditions?.sequence !== undefined) recordSequenceEvent(rule.id, env)
      if (!eventMatches(rule, env, latestScreenState)) continue
      if (!inValidityRange(rule)) {
        decisions.push({ ruleId: rule.id, outcome: 'outside-validity' })
        continue
      }
      if (rule.conditions?.sequence !== undefined && !sequenceSatisfied(rule.id, rule.conditions.sequence)) {
        decisions.push({ ruleId: rule.id, outcome: 'sequence-pending' })
        continue
      }

      // 复合条件：时间窗内至少命中 N 次才动作。本次事件计入命中。
      const count = rule.conditions.count
      if (count !== undefined && countHit(rule.id, count.withinMs) < count.atLeast) {
        decisions.push({ ruleId: rule.id, outcome: 'count-pending' })
        continue
      }
      if (!inTimeWindow(rule.conditions.timeWindow)) {
        decisions.push({ ruleId: rule.id, outcome: 'outside-time-window' })
        continue
      }

      const pkg = env.payload.packageName
      if (pkg !== undefined) {
        const c2 = checkPageAllowed({ packageName: pkg })
        if (!c2.allowed) {
          const decision = { ruleId: rule.id, outcome: 'blocked', reason: c2.reason }
          decisions.push(decision)
          await emitDecision(decision)
          continue
        }
      }

      const dedupeKey = `${rule.id}|${env.dedupeKey}`
      // 冷却时间跨重启保留：先查内存，再查持久化存储。
      const last = lastFired.get(dedupeKey) ?? cooldownStore?.get?.(dedupeKey) ?? 0
      if (now() - last < rule.cooldownMs) {
        decisions.push({ ruleId: rule.id, outcome: 'throttled' })
        continue
      }
      lastFired.set(dedupeKey, now())
      try {
        cooldownStore?.set?.(dedupeKey, now())
      } catch (error) {
        log(`personal-agent: cooldown persist failed: ${error?.message ?? error}`)
      }

      const wantedScreen = rule.conditions.screenState
      if (wantedScreen !== undefined && wantedScreen !== latestScreenState) {
        decisions.push({ ruleId: rule.id, outcome: 'skipped-screen-state', screenState: latestScreenState })
        continue
      }

      // 全局暂停（kill switch）：只记录决策，不执行任何动作。
      if (isPaused()) {
        const decision = { ruleId: rule.id, outcome: 'blocked', reason: 'kill-switch' }
        decisions.push(decision)
        continue
      }

      // 令牌桶限流：按规则分桶，避免风暴时连续触发。
      if (rateLimiter !== null && !rateLimiter.take(rule.id)) {
        const decision = { ruleId: rule.id, outcome: 'rate-limited' }
        decisions.push(decision)
        await emitDecision(decision)
        continue
      }

      const actionHandler = actionRegistry.get(rule.action.type)
      if (actionHandler === undefined) {
        const decision = { ruleId: rule.id, outcome: 'unsupported-action', action: rule.action.type }
        decisions.push(decision)
        await emitDecision(decision)
        continue
      }
      await actionHandler({
        rule,
        env,
        decisions,
        emit: emitDecision,
        screenState: latestScreenState,
        deferred,
      })
      continue

    }

    // 屏幕亮起后自动放行延迟队列；不需要外部再调一次 drainDeferred。
    if (env.event === 'screen_state' && env.payload.state === 'on') {
      const released = await drainDeferred()
      decisions.push(...released)
    }

    return { accepted: true, event: env, decisions }
  }

  const handle = async (rawEvent) => {
    const env = normalizeDeviceEvent(rawEvent, { now: now(), sourceId })
    if (env === null) return { accepted: false, decisions: [] }
    return handleEnvelope(env)
  }

  /**
   * 规则试算：只判定匹配、C2/C3 与冷却，不执行动作、不发通知、不写状态。
   * 给规则编辑界面做「这条规则会不会命中」的预览。
   */
  const preview = async (rule, rawEvent) => {
    const env = normalizeDeviceEvent(rawEvent, { now: now(), sourceId })
    if (env === null) return { matched: false, reason: 'invalid-event' }
    const screen = env.event === 'screen_state' ? env.payload.state : latestScreenState
    const explain = explainRuleConditions(rule, env, screen, now)
    const result = await previewResult(rule, env, screen)
    return { ...result, explain }
  }

  const previewResult = async (rule, env, screen) => {
    if (!eventMatches(rule, env, screen)) return { matched: false, reason: 'no-match' }
    if (!inValidityRange(rule)) return { matched: true, allowed: false, reason: 'outside-validity' }
    if (rule.conditions?.sequence !== undefined && !sequenceSatisfied(rule.id, rule.conditions.sequence)) {
      return { matched: true, allowed: false, reason: 'sequence-pending' }
    }
    const count = rule.conditions?.count
    if (count !== undefined && currentHits(rule.id, count.withinMs) < count.atLeast) {
      return { matched: true, allowed: false, reason: 'count-pending' }
    }
    if (!inTimeWindow(rule.conditions?.timeWindow)) return { matched: true, allowed: false, reason: 'outside-time-window' }
    const pkg = env.payload.packageName
    if (pkg !== undefined) {
      const c2 = checkPageAllowed({ packageName: pkg })
      if (!c2.allowed) return { matched: true, allowed: false, reason: c2.reason }
    }
    const dedupeKey = `${rule.id}|${env.dedupeKey}`
    const last = lastFired.get(dedupeKey) ?? cooldownStore?.get?.(dedupeKey) ?? 0
    if (now() - last < (rule.cooldownMs ?? 0)) return { matched: true, allowed: false, reason: 'throttled' }
    return {
      matched: true,
      allowed: true,
      mode: rule.mode ?? 'shadow',
      action: rule.action?.type ?? null,
    }
  }

  const drainDeferred = async () => {
    if (isOff(latestScreenState) || deferred.length === 0) return []
    const queued = deferred.splice(0, deferred.length)
    const released = []
    const enabled = await rulesStore.listEnabled()

    for (const item of queued) {
      const rule = enabled.find((entry) => entry.id === item.ruleId)
      if (rule === undefined || rule.enabled === false) continue

      if (isPaused()) {
        const decision = { ruleId: rule.id, outcome: 'blocked', reason: 'kill-switch' }
        released.push(decision)
        continue
      }

      if (now() - item.createdAt > maxDeferredAgeMs) {
        const decision = { ruleId: rule.id, outcome: 'deferred-expired', waitedMs: now() - item.createdAt }
        released.push(decision)
        await emitDecision(decision)
        continue
      }

      if (rule.conditions.screenState !== undefined && rule.conditions.screenState !== latestScreenState) {
        released.push({ ruleId: rule.id, outcome: 'deferred-skipped-screen-state', screenState: latestScreenState })
        continue
      }

      const pkg = item.event.payload?.packageName
      if (pkg !== undefined) {
        const c2 = checkPageAllowed({ packageName: pkg })
        if (!c2.allowed) {
          const decision = { ruleId: rule.id, outcome: 'blocked', reason: c2.reason, phase: 'release' }
          released.push(decision)
          await emitDecision(decision)
          continue
        }
      }

      let blockedReason = null
      for (const step of item.steps) {
        const checked = validatePhoneControlAction({ action: step.cap })
        if (!checked.ok) {
          blockedReason = checked.error
          break
        }
        if (step.cap === 'make_call' || step.cap === 'send_sms') {
          blockedReason = 'standing-constraint'
          break
        }
      }
      if (blockedReason !== null) {
        const decision = { ruleId: rule.id, outcome: 'blocked', reason: `c3:${blockedReason}`, phase: 'release' }
        released.push(decision)
        await emitDecision(decision)
        continue
      }

      const plan = {
        instructions: item.steps,
        source: 'personal-agent',
        ruleId: item.ruleId,
        event: item.event,
        deferredReason: 'screen-off',
        waitedMs: now() - item.createdAt,
      }
      if (rule.mode === 'shadow') {
        const decision = { ruleId: rule.id, outcome: 'shadow-released', steps: item.steps }
        released.push(decision)
        await emitDecision(decision)
        continue
      }
      try {
        const result = await executePlan(plan)
        if (result && result.status === 'error') {
          released.push({
            ruleId: rule.id,
            outcome: 'release-failed',
            error: result.error?.code ?? result.error?.message ?? String(result.error ?? 'plan failed'),
            waitedMs: plan.waitedMs,
          })
        } else {
          released.push({ ruleId: rule.id, outcome: 'released', waitedMs: plan.waitedMs })
        }
      } catch (error) {
        released.push({ ruleId: rule.id, outcome: 'release-failed', error: error?.message ?? String(error) })
      }
    }
    return released
  }

  return {
    handle,
    handleEnvelope,
    preview,
    drainDeferred,
    getScreenState: () => latestScreenState,
    deferredCount: () => deferred.length,
    history: () => recentDecisions.slice(),
    // 扩展点（M10）：插件可在运行时注册自定义动作，与内置动作走同一分发。
    registerAction: (name, handler) => actionRegistry.set(name, handler),
    listActions: () => actionRegistry.list(),
  }
}
