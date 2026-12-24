// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 令牌桶限流（PRD M3-F5 / M7-F6）。
 *
 * 按 key 各自维护一个桶（全局用固定 key，每规则用 ruleId）：
 * - capacity 是桶容量，也是突发上限；
 * - refillPerMs 是补一个令牌所需的毫秒数；
 * - take(key) 有令牌扣一个返回 true，否则 false。
 *
 * 纯内存、无副作用，now 可注入以便测试。
 */
export function createRateLimiter({ capacity = 60, refillPerMs = 1_000, now = Date.now, maxKeys = 500 } = {}) {
  if (!Number.isFinite(capacity) || capacity <= 0) throw new Error('capacity must be a positive number')
  if (!Number.isFinite(refillPerMs) || refillPerMs <= 0) throw new Error('refillPerMs must be a positive number')
  const buckets = new Map()

  const take = (key = 'global', cost = 1) => {
    if (!Number.isFinite(cost) || cost <= 0) return false
    const at = now()
    let bucket = buckets.get(key)
    if (bucket === undefined) {
      // 超过 key 上限时淘汰最旧的桶，避免被任意规则 id 撑爆内存。
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value)
      bucket = { tokens: capacity, at }
      buckets.set(key, bucket)
    } else if (at > bucket.at) {
      bucket.tokens = Math.min(capacity, bucket.tokens + (at - bucket.at) / refillPerMs)
      bucket.at = at
    }
    if (bucket.tokens < cost) return false
    bucket.tokens -= cost
    return true
  }

  const remaining = (key = 'global') => {
    const bucket = buckets.get(key)
    if (bucket === undefined) return capacity
    const gained = Math.max(0, now() - bucket.at) / refillPerMs
    return Math.min(capacity, bucket.tokens + gained)
  }

  return { take, remaining, capacity }
}
