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
import { validatePhoneControlAction } from '../phone-control.js'

export const DEFAULT_RULES_PATH = join(homedir(), '.dsh', 'dsh-mobile-agent', 'personal-agent-rules.json')

export const SCREEN_STATES = new Set(['on', 'off', 'dozing', 'unknown'])
export const RULE_MODES = new Set(['shadow', 'execute'])
const EVENT_CONTENT_PLACEHOLDER = /\$event\.(title|text)\b/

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

  const trigger = rule.trigger
  if (trigger === null || typeof trigger !== 'object' || !SUPPORTED_EVENTS.has(trigger.event)) {
    return { ok: false, error: 'invalid-trigger-event' }
  }
  const triggerPkg =
    typeof trigger.packageName === 'string' && trigger.packageName.length > 0 ? trigger.packageName : undefined

  const conditions = rule.conditions ?? {}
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
  if (hasContent && trigger.event !== 'notification_posted') {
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

  const action = rule.action
  if (action === null || typeof action !== 'object' || !['notify', 'plan'].includes(action.type)) {
    return { ok: false, error: 'invalid-action-type' }
  }
  const mode = RULE_MODES.has(rule.mode) ? rule.mode : 'shadow'

  const steps = []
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

  const cooldownMs = Number.isFinite(rule.cooldownMs) && rule.cooldownMs >= 0 ? rule.cooldownMs : 60_000
  if (cooldownMs > 24 * 60 * 60 * 1000) return { ok: false, error: 'cooldown-too-long' }

  if (usesNotificationContent({ title: action.title, body: action.body, steps }) && !hasContent) {
    return { ok: false, error: 'content-placeholders-require-has-content' }
  }

  return {
    ok: true,
    rule: {
      id,
      version: 1,
      enabled: rule.enabled !== false,
      mode,
      trigger: { event: trigger.event, packageName: triggerPkg },
      conditions: {
        screenState,
        packageAllowlist: allowlist,
        hasContent,
        titleContains,
      },
      action: {
        type: action.type,
        steps,
        title: typeof action.title === 'string' ? action.title.slice(0, 120) : undefined,
        body: typeof action.body === 'string' ? action.body.slice(0, 400) : undefined,
      },
      cooldownMs,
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
