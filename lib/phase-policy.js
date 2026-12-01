// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * PhasePolicy — 分级审批策略（Task 7）
 *
 * spec §4.4/§7：
 *   - 学习/探索期（phase='learning'）：强制逐步人工确认，approvalTimeoutAutoAllow 对该任务强制 false，不受全局默认 true；
 *   - 执行期（phase='executing'）：已验证配方超时自动通过，但仅限：非 C3 + 已学习固定对象/页面 + 参数/页面/目标未变；
 *   - noAlways：phone_control 永不"始终允许"；
 *   - 目标/页面/参数变化 → 强制人工确认。
 *
 * 纯函数，返回"本次审批应如何做"的决策；实际请求由 approval-bridge 执行。
 */

import { isHighRiskAction } from './phone-control.js'

/**
 * 决策一次动作的审批策略。
 * @param {object} ctx
 * @param {'learning'|'executing'} ctx.phase
 * @param {string} ctx.action
 * @param {object} [ctx.payload]
 * @param {boolean} [ctx.autoAllowGlobal] 全局 approvalTimeoutAutoAllow（默认 true）
 * @param {boolean} [ctx.fromVerifiedRecipe] 是否来自 verified 配方
 * @param {boolean} [ctx.targetLearned] 目标是否属于"已学习固定对象/页面"
 * @param {boolean} [ctx.contextUnchanged] 参数/页面/目标是否未变
 * @returns {{requireManual:boolean, autoAllowOnTimeout:boolean, reason:string, noAlways:boolean}}
 */
export const decideApproval = (ctx = {}) => {
  const action = String(ctx.action ?? '')
  const noAlways = true // phone_control 永不始终允许
  const base = { noAlways, requireManual: true, autoAllowOnTimeout: false }

  // C3 硬禁止：连审批都不给机会（调用方应先拦，这里再守一道）
  if (isHighRiskAction(action)) {
    return { ...base, reason: 'c3-forbidden' }
  }

  // 学习/探索期：强制逐步人工确认
  if (ctx.phase === 'learning') {
    return { ...base, reason: 'learning-phase-manual-step' }
  }

  // 执行期：已验证配方 + 非 C3 + 已学习固定对象 + 上下文未变 → 允许超时自动通过
  if (
    ctx.phase === 'executing' &&
    ctx.fromVerifiedRecipe === true &&
    ctx.targetLearned === true &&
    ctx.contextUnchanged === true
  ) {
    return {
      noAlways,
      requireManual: false,
      autoAllowOnTimeout: ctx.autoAllowGlobal !== false,
      reason: 'verified-fixed-target-auto-allow',
    }
  }

  // 执行期但目标未学习 / 上下文变化 → 强制人工确认
  return {
    ...base,
    reason: ctx.targetLearned !== true ? 'target-not-learned' : 'context-changed-requires-review',
  }
}

/** 上下文变化检测（目标/页面/参数任一变 → 需重新确认）。 */
export const contextChanged = (before = {}, after = {}) => {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  for (const k of keys) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) return true
  }
  return false
}
