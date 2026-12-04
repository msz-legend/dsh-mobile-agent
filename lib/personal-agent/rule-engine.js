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

function renderTemplate(value, env) {
  if (typeof value === 'string') {
    return value.replace(EVENT_PLACEHOLDER, (match, key) => {
      const candidate = env.payload?.[key]
      if (typeof candidate === 'string' || typeof candidate === 'number') return String(candidate)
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

function eventMatches(rule, env) {
  if (rule.trigger.event !== env.event) return false
  const wantedPkg = rule.trigger.packageName
  if (wantedPkg !== undefined && env.payload.packageName !== wantedPkg) return false
  const allowlist = rule.conditions.packageAllowlist
  if (Array.isArray(allowlist) && allowlist.length > 0) {
    const pkg = env.payload.packageName
    if (pkg === undefined || !allowlist.includes(pkg)) return false
  }
  // 显式声明需要正文的规则，只在事件信封确实保留了 title/text 时才匹配。
  // 正文只在通知白名单包上存在，避免占位符被渲染成字面量或错误包的文本。
  if (rule.conditions.hasContent === true) {
    if (env.event !== 'notification_posted') return false
    if (typeof env.payload.title !== 'string' && typeof env.payload.text !== 'string') return false
  }
  const titleContains = rule.conditions.titleContains
  if (typeof titleContains === 'string' && titleContains.length > 0) {
    if (env.event !== 'notification_posted') return false
    if (typeof env.payload.title !== 'string' || !env.payload.title.includes(titleContains)) return false
  }
  return true
}

export function createRuleEngine({
  rulesStore,
  log = () => {},
  notify = async () => {},
  executePlan = async () => ({}),
  now = Date.now,
  maxDeferredAgeMs = DEFAULT_MAX_DEFERRED_AGE_MS,
} = {}) {
  const lastFired = new Map()
  const deferred = []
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

  const handle = async (rawEvent) => {
    const env = normalizeDeviceEvent(rawEvent, { now: now() })
    if (env === null) return { accepted: false, decisions: [] }
    if (env.event === 'screen_state') latestScreenState = env.payload.state

    const decisions = []
    const rules = await rulesStore.listEnabled()

    for (const rule of rules) {
      if (!eventMatches(rule, env)) continue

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
      const last = lastFired.get(dedupeKey) ?? 0
      if (now() - last < rule.cooldownMs) {
        decisions.push({ ruleId: rule.id, outcome: 'throttled' })
        continue
      }
      lastFired.set(dedupeKey, now())

      const wantedScreen = rule.conditions.screenState
      if (wantedScreen !== undefined && wantedScreen !== latestScreenState) {
        decisions.push({ ruleId: rule.id, outcome: 'skipped-screen-state', screenState: latestScreenState })
        continue
      }

      if (rule.action.type === 'notify') {
        const decision = {
          ruleId: rule.id,
          outcome: 'notified',
          event: env.event,
          title: renderTemplate(rule.action.title ?? rule.id, env),
          body: renderTemplate(rule.action.body ?? '', env),
        }
        decisions.push(decision)
        await emitDecision(decision)
        continue
      }

      // execute 分支：再过一次 C3，防止规则文件被手工篡改。
      const steps = []
      let blockedReason = null
      for (const step of rule.action.steps) {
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
        await emitDecision(decision)
        continue
      }

      if (isOff(latestScreenState) && steps.some(stepRequiresDisplay)) {
        deferred.push({ ruleId: rule.id, event: env, steps, createdAt: now() })
        const decision = {
          ruleId: rule.id,
          outcome: 'deferred-screen-off',
          screenState: latestScreenState,
          stepCaps: steps.map((step) => step.cap),
        }
        decisions.push(decision)
        await emitDecision(decision)
        continue
      }

      if (rule.mode === 'shadow') {
        const decision = { ruleId: rule.id, outcome: 'shadow', steps }
        decisions.push({ ruleId: rule.id, outcome: 'shadow' })
        await emitDecision(decision)
        continue
      }

      const plan = {
        instructions: steps,
        source: 'personal-agent',
        ruleId: rule.id,
        event: env,
      }
      try {
        await executePlan(plan)
        decisions.push({ ruleId: rule.id, outcome: 'executed' })
      } catch (error) {
        decisions.push({ ruleId: rule.id, outcome: 'execute-failed', error: error?.message ?? String(error) })
      }
    }

    // 屏幕亮起后自动放行延迟队列；不需要外部再调一次 drainDeferred。
    if (env.event === 'screen_state' && env.payload.state === 'on') {
      const released = await drainDeferred()
      decisions.push(...released)
    }

    return { accepted: true, event: env, decisions }
  }

  const drainDeferred = async () => {
    if (isOff(latestScreenState) || deferred.length === 0) return []
    const queued = deferred.splice(0, deferred.length)
    const released = []
    const enabled = await rulesStore.listEnabled()

    for (const item of queued) {
      const rule = enabled.find((entry) => entry.id === item.ruleId)
      if (rule === undefined || rule.enabled === false) continue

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
        await executePlan(plan)
        released.push({ ruleId: rule.id, outcome: 'released', waitedMs: plan.waitedMs })
      } catch (error) {
        released.push({ ruleId: rule.id, outcome: 'release-failed', error: error?.message ?? String(error) })
      }
    }
    return released
  }

  return {
    handle,
    drainDeferred,
    getScreenState: () => latestScreenState,
    deferredCount: () => deferred.length,
    history: () => recentDecisions.slice(),
  }
}
