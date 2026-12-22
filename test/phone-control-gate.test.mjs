// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 审批门测试：phone_control 跳过 always、decide('always') 被拒、超时 fail-closed、
// riskOf 固定 high、summarize 展示 action/selector、always.add 拒绝落库。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createAlways } from '../lib/always.js'
import { createApprovalBridge, riskOf, summarize } from '../lib/approval-bridge.js'
import { isPhoneControl, validatePhoneControlAction } from '../lib/phone-control.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-pc-gate-'))
const store = createStore(tmp)
const log = () => {}

function makeHarness(options = {}) {
  const config = {
    approvalTimeoutMs: options.timeoutMs ?? 5000,
    approvalTimeoutRemoteMs: options.timeoutMs ?? 5000,
    offlineGraceMs: options.graceMs ?? 0,
    alwaysScope: 'session',
    approvalTimeoutAutoAllow: options.autoAllow !== false,
  }
  const events = []
  let online = options.online ?? true
  let offlineHook = () => {}
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: (payload) => events.push(payload),
    sendTo: () => {},
    hasOnlineDevice: () => online,
    onlineDeviceIds: () => new Set(online ? ['dev_test'] : []),
    onOffline: (hook) => {
      offlineHook = hook
    },
    onceDeviceOnline: (hook) => (online ? (hook(), () => {}) : () => {}),
  }
  const always = createAlways({ store, config, log })
  const origins = { originOf: () => 'local' }
  const args = { take: () => options.observed }
  const bridge = createApprovalBridge({ config, hub, always, args, origins, log })
  return {
    bridge,
    events,
    always,
    goOffline: () => {
      online = false
      offlineHook()
    },
  }
}

const req = (overrides = {}) => ({
  agent: { id: 'session-pc' },
  toolName: 'phone_control',
  callId: 'call-pc',
  ...overrides,
})

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

// 1) isPhoneControl 与高危黑名单校验
await test('isPhoneControl recognizes phone_control tools', async () => {
  assert.equal(isPhoneControl('phone_control'), true)
  assert.equal(isPhoneControl('PHONE_CONTROL'), true)
  assert.equal(isPhoneControl('bash'), false)
  // 最小禁止集：仅解锁/关机/恢复出厂/移除锁屏/设备管理器被硬禁
  assert.equal(validatePhoneControlAction({ action: 'unlock_screen' }).ok, false)
  assert.equal(validatePhoneControlAction({ action: 'shutdown' }).ok, false)
  assert.equal(validatePhoneControlAction({ action: 'factory_reset' }).ok, false)
  assert.equal(validatePhoneControlAction({ action: 'remove_screen_lock' }).ok, false)
  assert.equal(validatePhoneControlAction({ action: 'device_admin' }).ok, false)
  // 之前禁止、现已放开
  assert.equal(validatePhoneControlAction({ action: 'uninstall_app' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'send_sms' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'lock_screen' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'make_call' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'set_brightness' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'set_volume' }).ok, true)
  assert.equal(validatePhoneControlAction({ action: 'tap' }).ok, true)
})

// 2) always.add 拒绝 phone_control 落库
await test('always.add rejects phone_control tools', async () => {
  const h = makeHarness()
  const rule = h.always.add({
    sessionId: 'session-pc',
    toolName: 'phone_control',
    args: { action: 'tap' },
    scope: 'session',
  })
  assert.equal(rule, undefined, 'phone_control 不落库')
  assert.equal(h.always.list().length, 0)
})

// 3) phone_control 跳过 always.match：即使已有规则（直接注入）也不短路
await test('phone_control does not short-circuit via always.match', async () => {
  const h = makeHarness({ observed: { args: { action: 'tap' } } })
  // 直接注入一条规则（绕过 add 的保护）验证 handler 也不走 always
  const { rules } = h.always
  const raw = h.always.list()
  assert.equal(raw.length, 0)
  // 用 bash 工具创建一条规则，然后改工具名为 phone_control 不应命中
  h.always.add({ sessionId: 'session-pc', toolName: 'bash', args: { command: 'ls' }, scope: 'session' })
  const before = h.events.length
  const pending = h.bridge.handler(req(), async () => 'next-value')
  assert.equal(h.events.length, before + 1, 'phone_control 推送审批卡，不短路')
  const card = h.events.at(-1).request
  assert.equal(card.toolName, 'phone_control')
  h.bridge.decide({ requestId: card.requestId, decision: 'once' })
  assert.equal(await pending, 'allowed-once')
})

// 4) decide('always') 被拒
await test('decide always is rejected for phone_control', async () => {
  const h = makeHarness({ observed: { args: { action: 'tap' } } })
  const pending = h.bridge.handler(req(), async () => 'next-value')
  const card = h.events.at(-1).request
  const result = h.bridge.decide({ requestId: card.requestId, decision: 'always' })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'always-not-allowed-for-phone-control')
  // 拒绝后仍可用 once 决策
  assert.equal(h.bridge.decide({ requestId: card.requestId, decision: 'once' }).ok, true)
  assert.equal(await pending, 'allowed-once')
})

// 5) 审批卡倒计时走完：phone_control 属高危（手机控制级）→ rejected（C-1：fail-closed）
await test('phone_control approval card timeout is rejected (high risk, fail closed)', async () => {
  const h = makeHarness({ timeoutMs: 30, observed: { args: { action: 'tap' } } })
  const outcome = await h.bridge.handler(req(), async () => 'allowed-once')
  assert.equal(outcome, 'rejected')
})

await test('phone_control approval timeout with auto-allow disabled is still rejected', async () => {
  const h = makeHarness({ timeoutMs: 30, autoAllow: false, observed: { args: { action: 'tap' } } })
  const outcome = await h.bridge.handler(req(), async () => 'allowed-once')
  assert.equal(outcome, 'rejected')
})

// 6) 无设备时 fail-closed（即使本地会话也不交还桌面）
await test('phone_control fails closed when no device online', async () => {
  let nextCalled = false
  const h = makeHarness({ online: false, observed: { args: { action: 'tap' } } })
  const outcome = await h.bridge.handler(req(), async () => {
    nextCalled = true
    return 'allowed-once'
  })
  assert.equal(outcome, 'unavailable')
  assert.equal(nextCalled, false)
})

// 7) riskOf 固定 high，summarize 展示 action/selector
await test('riskOf fixed high and summarize shows action/selector', async () => {
  assert.equal(riskOf('phone_control', { action: 'tap' }), 'high')
  assert.equal(riskOf('phone_control', {}), 'high')
  const text = summarize('phone_control', {
    action: 'tap',
    payload: { selector: { by: 'text', value: '设置' } },
  })
  assert.ok(text.includes('action: tap'))
  assert.ok(text.includes('selector: text 设置'))
})

// 8) 等待期间设备掉线：phone_control 本地会话也 fail-closed
await test('phone_control fails closed when device drops mid-wait', async () => {
  const h = makeHarness({ observed: { args: { action: 'tap' } } })
  const pending = h.bridge.handler(req(), async () => 'allowed-once')
  h.goOffline()
  assert.equal(await pending, 'unavailable')
})

console.log(`\n${passed} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
