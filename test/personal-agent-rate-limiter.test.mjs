// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 令牌桶限流的用例：突发上限、按时间补充、按 key 隔离、参数校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createRateLimiter } from '../lib/personal-agent/rate-limiter.js'

test('令牌桶：突发用尽后按时间补充', () => {
  let now = 0
  const limiter = createRateLimiter({ capacity: 2, refillPerMs: 1_000, now: () => now })

  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), false)

  now = 1_000
  assert.equal(limiter.remaining('a'), 1)
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('a'), false)

  // 补满不超过容量。
  now = 100_000
  assert.equal(limiter.remaining('a'), 2)
})

test('令牌桶：不同 key 互不影响', () => {
  const limiter = createRateLimiter({ capacity: 1, refillPerMs: 60_000, now: () => 0 })
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('b'), true)
  assert.equal(limiter.take('a'), false)
  assert.equal(limiter.take('b'), false)
})

test('令牌桶：参数非法时拒绝创建', () => {
  assert.throws(() => createRateLimiter({ capacity: 0 }), /capacity/)
  assert.throws(() => createRateLimiter({ refillPerMs: 0 }), /refillPerMs/)
})

test('令牌桶：非法 cost 直接拒绝，且不消耗令牌', () => {
  const limiter = createRateLimiter({ capacity: 1, now: () => 0 })
  assert.equal(limiter.take('a', 0), false)
  assert.equal(limiter.take('a', -1), false)
  assert.equal(limiter.take('a', Number.NaN), false)
  assert.equal(limiter.remaining('a'), 1)
})

test('令牌桶：key 超过上限时淘汰最旧的桶', () => {
  const limiter = createRateLimiter({ capacity: 1, refillPerMs: 1_000, now: () => 0, maxKeys: 2 })
  assert.equal(limiter.take('a'), true)
  assert.equal(limiter.take('b'), true)
  assert.equal(limiter.take('c'), true)
  // a 已被淘汰，等同于新桶。
  assert.equal(limiter.remaining('a'), 1)
  assert.equal(limiter.remaining('c'), 0)
})

test('令牌桶：remaining 对未使用的 key 返回容量', () => {
  const limiter = createRateLimiter({ capacity: 3, now: () => 0 })
  assert.equal(limiter.remaining('unused'), 3)
  assert.equal(limiter.capacity, 3)
})
