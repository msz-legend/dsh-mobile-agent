// 规则级熔断：连续失败的规则暂时不再触发模型任务，冷却后只放行一次试探。

export const DEFAULT_BREAKER_THRESHOLD = 5
export const DEFAULT_BREAKER_WINDOW_MS = 10 * 60_000
export const DEFAULT_BREAKER_COOLDOWN_MS = 30 * 60_000

const breakerKey = (ruleId) => `breaker:${String(ruleId)}`

export const createCircuitBreaker = ({
  store,
  threshold = DEFAULT_BREAKER_THRESHOLD,
  windowMs = DEFAULT_BREAKER_WINDOW_MS,
  cooldownMs = DEFAULT_BREAKER_COOLDOWN_MS,
  now = Date.now,
} = {}) => {
  if (store === undefined || store === null || typeof store.getSetting !== 'function') {
    throw new TypeError('invalid-store')
  }
  const read = (ruleId) => {
    try {
      const raw = store.getSetting(breakerKey(ruleId))
      if (raw === null || raw === undefined) return null
      const parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object') return null
      const count = Number(parsed.count)
      const since = Number(parsed.since)
      return Number.isFinite(count) && Number.isFinite(since) ? { count, since } : null
    } catch {
      return null
    }
  }
  // 冷却期内保持打开；冷却结束后视为半开，只放行一次试探。
  const isOpen = (ruleId) => {
    const state = read(ruleId)
    return state !== null && state.count >= threshold && now() - state.since < cooldownMs
  }
  return {
    state: read,
    isOpen,
    // 当前打开的规则列表，供健康摘要与管理面展示；不支持枚举设置时返回空数组。
    openRules: () => {
      if (typeof store.listSettings !== 'function') return []
      return store
        .listSettings()
        .map((item) => String(item.key))
        .filter((key) => key.startsWith('breaker:'))
        .map((key) => key.slice('breaker:'.length))
        .filter((ruleId) => isOpen(ruleId))
    },
    recordSuccess: (ruleId) => {
      store.deleteSetting(breakerKey(ruleId))
    },
    recordFailure: (ruleId) => {
      const at = now()
      const previous = read(ruleId)
      const withinWindow = previous !== null && at - previous.since <= windowMs
      const next = {
        count: withinWindow ? previous.count + 1 : 1,
        since: withinWindow ? previous.since : at,
      }
      store.setSetting(breakerKey(ruleId), JSON.stringify(next))
      return { tripped: next.count >= threshold, count: next.count }
    },
  }
}
