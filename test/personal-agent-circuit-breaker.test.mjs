import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createCircuitBreaker } from '../lib/personal-agent/circuit-breaker.js'

const memoryStore = () => {
  const map = new Map()
  return {
    getSetting: (key) => (map.has(key) ? map.get(key) : null),
    setSetting: (key, value) => {
      map.set(key, value)
    },
    deleteSetting: (key) => {
      map.delete(key)
    },
  }
}

test('连续失败达到阈值后打开，冷却结束后半开', () => {
  let clock = 0
  const breaker = createCircuitBreaker({
    store: memoryStore(),
    threshold: 3,
    windowMs: 1000,
    cooldownMs: 5000,
    now: () => clock,
  })
  assert.equal(breaker.isOpen('r1'), false)
  clock = 100
  assert.deepEqual(breaker.recordFailure('r1'), { tripped: false, count: 1 })
  clock = 200
  breaker.recordFailure('r1')
  clock = 300
  assert.deepEqual(breaker.recordFailure('r1'), { tripped: true, count: 3 })
  assert.equal(breaker.isOpen('r1'), true)
  clock = 5300
  assert.equal(breaker.isOpen('r1'), false)
  // 存储不支持枚举设置时，打开列表为空而不是报错。
  assert.deepEqual(breaker.openRules(), [])
  // 半开后的失败从 1 重新计数（失败窗口同样已过期）。
  assert.deepEqual(breaker.recordFailure('r1'), { tripped: false, count: 1 })
})

test('openRules 只列出当前打开的规则', () => {
  const map = new Map()
  const store = {
    getSetting: (key) => (map.has(key) ? map.get(key) : null),
    setSetting: (key, value) => map.set(key, value),
    deleteSetting: (key) => map.delete(key),
    listSettings: () => [...map.entries()].map(([key, value]) => ({ key, value })),
  }
  let clock = 0
  const breaker = createCircuitBreaker({ store, threshold: 2, windowMs: 10_000, cooldownMs: 1000, now: () => clock })
  breaker.recordFailure('r1')
  breaker.recordFailure('r1')
  breaker.recordFailure('r2')
  assert.deepEqual(breaker.openRules(), ['r1'])
  clock = 1001
  assert.deepEqual(breaker.openRules(), [])
})

test('成功会清零，失败窗口过期后重新计数', () => {
  let clock = 0
  const breaker = createCircuitBreaker({
    store: memoryStore(),
    threshold: 2,
    windowMs: 100,
    cooldownMs: 1000,
    now: () => clock,
  })
  breaker.recordFailure('r1')
  breaker.recordSuccess('r1')
  assert.equal(breaker.state('r1'), null)
  clock = 10
  breaker.recordFailure('r1')
  clock = 20
  assert.deepEqual(breaker.recordFailure('r1'), { tripped: true, count: 2 })
  clock = 200
  assert.deepEqual(breaker.recordFailure('r1'), { tripped: false, count: 1 })
})

test('损坏的设置值被忽略，非法 store 被拒绝', () => {
  const store = memoryStore()
  store.setSetting('breaker:r1', 'not json')
  const breaker = createCircuitBreaker({ store, threshold: 1, now: () => 0 })
  assert.equal(breaker.state('r1'), null)
  assert.equal(breaker.isOpen('r1'), false)
  assert.throws(() => createCircuitBreaker({}), TypeError)
})

test('非对象或字段非数字的设置值同样被忽略', () => {
  const store = memoryStore()
  store.setSetting('breaker:r1', 'null')
  store.setSetting('breaker:r2', '{"count":"x","since":1}')
  store.setSetting('breaker:r3', '[1,2]')
  const breaker = createCircuitBreaker({ store, threshold: 1, now: () => 0 })
  for (const ruleId of ['r1', 'r2', 'r3']) {
    assert.equal(breaker.state(ruleId), null, ruleId)
    assert.equal(breaker.isOpen(ruleId), false, ruleId)
  }
})
