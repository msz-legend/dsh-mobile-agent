// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 事件去抖与聚合（PRD M2-F6）。
 *
 * 同一 correlationId（或同来源同类型同窗口）的连发消息合并为一次触发，
 * 避免群消息风暴把预算和审批队列打爆。只做纯内存窗口，
 * 与冷却、令牌桶共同构成风暴抑制的三道闸门。
 */

export const DEFAULT_DEBOUNCE_WINDOW_MS = 2000

export function createEventDebouncer({ windowMs = DEFAULT_DEBOUNCE_WINDOW_MS, now = Date.now } = {}) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) throw new Error('invalid-debounce-window')
  const recent = new Map()

  /**
   * 返回 { suppressed, key, count }。首次事件放行，窗口内同 key 事件只累加计数。
   * correlationId 优先，否则按 sourceId + event + 包名分组。
   */
  const take = (env) => {
    if (!env || typeof env !== 'object') return { suppressed: false, key: '', count: 1 }
    const correlation = typeof env.correlationId === 'string' ? env.correlationId.trim() : ''
    const group = correlation
      ? `corr:${correlation}`
      : `src:${env.sourceId ?? ''}|${env.event ?? ''}|${env.payload?.packageName ?? ''}`
    const at = Number(now())
    const prev = recent.get(group)
    if (prev && at - prev.at < windowMs) {
      prev.count += 1
      prev.at = at
      recent.set(group, prev)
      return { suppressed: true, key: group, count: prev.count }
    }
    recent.set(group, { at, count: 1 })
    if (recent.size > 500) {
      for (const [key, value] of recent) if (at - value.at >= windowMs) recent.delete(key)
      if (recent.size > 500) recent.delete(recent.keys().next().value)
    }
    return { suppressed: false, key: group, count: 1 }
  }

  return { take, size: () => recent.size }
}
