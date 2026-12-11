// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * settle 步注入（决策⑤ / CLI inject-settle 的核心）。
 *
 * 教训（2026-12-11 时钟回放）：FAB 点击后面板有展开动画，滚轮手势落在动画
 * 完成前会被面板静默吞掉。修复 = 在开面板动作后插入 wait_ui settle 步，
 * 等面板内的稳定控件（如 com.coloros.alarmclock:id/save）出现再继续。
 */
import { PHONE_RISK_BY_CAP } from './phone-plan-schema.js'

export const DEFAULT_SETTLE_TIMEOUT_MS = 5000
export const SETTLE_CAP = 'wait_ui'
const SELECTOR_KEYS = new Set(['resourceId', 'text', 'description'])

/**
 * 在 steps[afterIndex] 之后插入 wait_ui 步；返回 {ok, steps, insertedAt} 或 {ok:false, error}。
 * 纯函数：不修改入参数组。
 */
export function injectSettleStep(steps, { afterIndex, selector, timeoutMs = DEFAULT_SETTLE_TIMEOUT_MS } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return { ok: false, error: 'steps must be a non-empty array' }
  if (!Number.isInteger(afterIndex) || afterIndex < 0 || afterIndex >= steps.length) {
    return { ok: false, error: `afterIndex out of range: ${afterIndex} (0..${steps.length - 1})` }
  }
  if (selector === null || typeof selector !== 'object' || Array.isArray(selector)) {
    return { ok: false, error: 'selector must be {by, value}' }
  }
  if (!SELECTOR_KEYS.has(selector.by)) {
    return { ok: false, error: `selector.by must be one of: ${[...SELECTOR_KEYS].join(', ')}` }
  }
  if (typeof selector.value !== 'string' || selector.value.trim() === '') {
    return { ok: false, error: 'selector.value must be a non-empty string' }
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
    return { ok: false, error: `timeoutMs must be an integer in (0, 60000]: ${timeoutMs}` }
  }
  const anchor = steps[afterIndex]
  if (anchor === null || typeof anchor !== 'object' || !PHONE_RISK_BY_CAP[anchor.cap]) {
    return { ok: false, error: `anchor step has unknown cap: ${anchor?.cap}` }
  }
  const settleStep = {
    cap: SETTLE_CAP,
    args: {
      selector: { by: selector.by, value: selector.value, matchIndex: 0 },
      timeoutMs,
    },
  }
  const next = [...steps.slice(0, afterIndex + 1), settleStep, ...steps.slice(afterIndex + 1)]
  return { ok: true, steps: next, insertedAt: afterIndex + 1 }
}
