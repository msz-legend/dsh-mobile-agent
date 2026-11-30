// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * show_notification（手机端提醒）端到端测试。
 *
 * 用真实 approval-bridge + stub hub/controlPlane + 真实 createPhoneControlTool，
 * 验证：工具 schema 暴露、审批门生效、成功下发完整 payload、拒绝/掉线不下发、
 * 控制面抛异常被转成结构化 error。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'

import { createPhoneControlTool } from '../index.js'
import { PHONE_CONTROL_SCHEMA, validatePhoneControlAction } from '../lib/phone-control.js'
import { createApprovalBridge } from '../lib/approval-bridge.js'
import { createStore } from '../lib/store.js'
import { createAlways } from '../lib/always.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-notify-'))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

/** 构造真实审批桥 + stub hub/controlPlane + 真实工具对象。 */
function makeHarness(options = {}) {
  const config = {
    approvalTimeoutMs: options.timeoutMs ?? 40,
    approvalTimeoutRemoteMs: options.timeoutMs ?? 40,
    approvalTimeoutAutoAllow: false,
    offlineGraceMs: 0,
    alwaysScope: 'session',
  }
  const events = []
  const executeCalls = []
  let online = options.online ?? true
  let offlineHook = () => {}
  const hub = {
    broadcast: (p) => events.push(p),
    broadcastLoopback: (p) => events.push(p),
    sendTo: () => {},
    hasOnlineDevice: () => online,
    onlineDeviceIds: () => new Set(online ? ['dev_test'] : []),
    onceDeviceOnline: (hook) => {
      if (online) { hook(); return () => {} }
      return () => {}
    },
    onOffline: (hook) => { offlineHook = hook },
  }
  const store = createStore(path.join(tmp, 'case-' + Math.random().toString(36).slice(2)))
  const always = createAlways({ store, config, log: () => {} })
  const bridge = createApprovalBridge({
    config, hub, always, log: () => {},
    args: { take: () => undefined },
    origins: { originOf: () => 'local' },
  })
  const controlPlane = {
    execute: async (deviceId, instruction) => {
      executeCalls.push({ deviceId, instruction })
      if (options.throwOnExecute) throw new Error('手机端不可用')
      return { status: 'ok', data: { shown: true } }
    },
    start: () => {}, stop: () => {},
  }
  const tool = createPhoneControlTool({ bridge, controlPlane })
  return {
    invoke: (args) => tool.invoke(args),
    card: () => events.filter((e) => e.type === 'approval').at(-1)?.request,
    decide: (decision) => bridge.decide({ requestId: events.filter((e) => e.type === 'approval').at(-1)?.request?.requestId, decision, deviceId: 'dev_test' }),
    executeCalls,
    goOffline: () => { online = false; offlineHook() },
  }
}

const notifyArgs = {
  action: 'show_notification',
  payload: { title: '日程提醒', message: '15:00 开会', notificationId: 42 },
}

await test('schema exposes show_notification with title/message fields', async () => {
  const enums = PHONE_CONTROL_SCHEMA.inputSchema.properties.action.enum
  assert.ok(enums.includes('show_notification'))
  const props = PHONE_CONTROL_SCHEMA.inputSchema.properties.payload.properties
  assert.ok(props.title && props.message && props.notificationId && props.ongoing)
  assert.equal(validatePhoneControlAction(notifyArgs).ok, true)
})

await test('approved once → instruction with full payload sent to phone', async () => {
  const h = makeHarness()
  const pending = h.invoke(notifyArgs)
  await tick()
  const card = h.card()
  assert.ok(card?.requestId)
  assert.equal(card.risk, 'high')
  assert.match(card.summary, /action: show_notification/)
  assert.equal(h.decide('once').outcome, 'allowed-once')
  const result = await pending
  assert.equal(result.status, 'ok')
  assert.equal(h.executeCalls.length, 1)
  const sent = h.executeCalls[0].instruction
  assert.equal(sent.action, 'show_notification')
  assert.equal(sent.payload.title, '日程提醒')
  assert.equal(sent.payload.message, '15:00 开会')
  assert.equal(sent.payload.notificationId, 42)
})

await test('reject → approval-rejected, no notification sent', async () => {
  const h = makeHarness()
  const pending = h.invoke(notifyArgs)
  await tick()
  h.decide('reject')
  const result = await pending
  assert.equal(result.error.code, 'approval-rejected')
  assert.equal(h.executeCalls.length, 0)
})

await test('device offline during approval → fail-closed, no notification sent', async () => {
  const h = makeHarness({ timeoutMs: 80 })
  const pending = h.invoke(notifyArgs)
  await tick()
  h.goOffline()
  const result = await pending
  assert.equal(result.error.code, 'approval-unavailable')
  assert.equal(h.executeCalls.length, 0)
})

await test('control-plane throw → structured execution_failed error (no crash)', async () => {
  const h = makeHarness({ throwOnExecute: true })
  const pending = h.invoke(notifyArgs)
  await tick()
  h.decide('once')
  const result = await pending
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'execution_failed')
  assert.match(result.error.message, /手机端不可用/)
  assert.equal(h.executeCalls.length, 1)
})

console.log(`\n${passed} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
