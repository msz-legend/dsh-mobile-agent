// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 一次性连接码（扫码/deep-link 一键配对）契约测试。
 * 关注：随机生成、单次消费、过期失效、非法输入、内存态不落盘。
 */
import assert from 'node:assert/strict'
import { createQuickLink } from '../lib/quick-link.js'

let passed = 0
const pass = (name) => {
  passed += 1
  console.log('PASS', name)
}

// L1：生成 6 位数字码 + 有效期元信息；不落盘（模块只操作内存）。
{
  let clock = 1_000_000
  const link = createQuickLink({ now: () => clock, randomCode: () => '042857' })
  const issued = link.issue()
  assert.equal(issued.code, '042857')
  assert.equal(issued.createdAt, clock)
  assert.equal(issued.expiresAt, clock + 5 * 60_000)
  assert.equal(issued.ttlMs, 5 * 60_000)
  pass('L1 issue returns 6-digit code + ttl metadata')
}

// L2：单次消费——第一次 true，重放 false。
{
  const link = createQuickLink({ randomCode: () => '123456' })
  link.issue()
  assert.equal(link.verify('123456'), true, 'first use succeeds')
  assert.equal(link.verify('123456'), false, 'replay rejected')
  assert.equal(link.describe().pending, 0)
  pass('L2 code is single-use, replay rejected')
}

// L3：过期失效（到点即拒，且清理）。
{
  let clock = 10_000
  const link = createQuickLink({ now: () => clock, ttlMs: 1000, randomCode: () => '654321' })
  link.issue()
  assert.equal(link.verify('654321'), true)
  link.issue()
  clock += 1001
  assert.equal(link.verify('654321'), false, 'expired code rejected')
  pass('L3 expired code rejected')
}

// L4：非法输入（空/非字符串/未知码）一律 false，不抛异常。
{
  const link = createQuickLink({ randomCode: () => '111111' })
  link.issue()
  for (const value of [undefined, null, '', 123456, 'abc', '000000']) {
    assert.equal(link.verify(value), false, `input ${String(value)} must be rejected`)
  }
  assert.equal(link.verify(' 111111 '), true, 'whitespace-padded valid code is trimmed and accepted')
  pass('L4 invalid/unknown inputs rejected without throw; whitespace trimmed')
}

// L5：碰撞不出重复码——已存在的码不会被 issue 覆盖。
{
  const seq = ['222222', '222222', '333333']
  let index = 0
  const link = createQuickLink({ randomCode: () => seq[index++] ?? '444444' })
  const a = link.issue()
  const b = link.issue()
  assert.equal(a.code, '222222')
  assert.equal(b.code, '333333', 'collision retried, original code preserved')
  assert.equal(link.verify(a.code), true, 'first code still valid after collision')
  pass('L5 collision retry preserves original code')
}

console.log(`\n${passed} checks passed`)
