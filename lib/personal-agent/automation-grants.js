// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 自动化审批「始终允许」的有界授权规则（手机界面方案 ch. 6.3）。
 *
 * 它与交互式 always 规则表（lib/always.js）完全隔离：只对自动化审批卡生效，
 * 绑定 ruleId + action + args(argsDigest)，且动作必须在粗粒度白名单内。
 * 命中后只跳过本次 require-approval 弹卡，不绕过 kill switch、预算、限流、
 * C2/C3 复核与规则 maxSteps。
 */

import { argsDigest } from './action-executor.js'

export const MAX_AUTOMATION_GRANTS = 100

export const AUTOMATION_ALWAYS_ACTIONS = Object.freeze(new Set([
  'launch_app',
  'tap',
  'swipe',
  'set_brightness',
  'set_volume',
  'back',
  'home',
  'recents',
]))

const MCP_TOOL_NAME = /^mcp:[a-z0-9_-]+:[a-z0-9_-]+$/i

export function isAutomationAlwaysAllowed(action) {
  if (typeof action !== 'string') return false
  return AUTOMATION_ALWAYS_ACTIONS.has(action) || MCP_TOOL_NAME.test(action)
}

/**
 * 从审批卡上下文提取可记忆的自动化动作指纹。
 * 审批卡由 planRunner 单步计划生成，args.steps[0] 即本次动作。
 */
export function automationAlwaysTarget(entry) {
  if (entry?.automation !== true) return { ok: false, error: 'always-not-allowed-for-automation' }
  const ruleId = typeof entry.ruleId === 'string' && entry.ruleId !== '' ? entry.ruleId : null
  const steps = entry.args?.steps
  if (ruleId === null || !Array.isArray(steps) || steps.length !== 1) {
    return { ok: false, error: 'always-fingerprint-unavailable' }
  }
  const action = steps[0]?.cap
  if (!isAutomationAlwaysAllowed(action)) return { ok: false, error: 'always-not-allowed-for-automation' }
  return { ok: true, ruleId, action, argsDigest: argsDigest(steps[0].args) }
}

/** 事件库适配器：持久化、审计与查询共用同一个入口。 */
export function createAutomationGrants({ eventStore, log = () => {} } = {}) {
  const add = (target) => {
    if (target?.ok !== true) return { ok: false, error: target?.error ?? 'invalid-automation-grant' }
    if (!isAutomationAlwaysAllowed(target.action)) return { ok: false, error: 'always-not-allowed-for-automation' }
    if (eventStore === undefined) return { ok: false, error: 'automation-grants-unavailable' }
    const saved = eventStore.addAutomationGrant?.(target)
    if (saved?.ok !== true) return { ok: false, error: saved?.error ?? 'automation-grant-failed' }
    if (saved.duplicate !== true) {
      try {
        eventStore.appendAudit?.({
          actor: 'device',
          action: 'always-rule-add',
          decision: 'allowed',
          detail: { ruleId: target.ruleId, action: target.action, argsDigest: target.argsDigest },
        })
      } catch (error) {
        log(`automation-grants: audit append failed: ${error?.message ?? error}`)
      }
    }
    return { ok: true, id: saved.id, duplicate: saved.duplicate === true, rule: { scope: 'automation', ...target } }
  }

  const find = (target) => {
    if (target?.ok !== true || eventStore === undefined) return null
    if (!isAutomationAlwaysAllowed(target.action)) return null
    return eventStore.findAutomationGrant?.(target) ?? null
  }

  return {
    add,
    find,
    list: (options) => eventStore?.listAutomationGrants?.(options) ?? [],
    revoke: (id) => eventStore?.revokeAutomationGrant?.(id) === true,
    revokeForRule: (ruleId) => eventStore?.revokeAutomationGrantsForRule?.(ruleId) ?? 0,
  }
}
