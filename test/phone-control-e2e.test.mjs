// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * phone_control 端到端审批门测试。
 *
 * 不启动真实宿主/edge：用真实 approval-bridge + stub hub，构造与插件相同的
 * phoneControlTool；再交给真实的 registerRoutes HTTP handler。
 * 测试从 HTTP POST /phone-control/invoke 发起调用，模拟手机端从审批卡取 requestId
 * 调 bridge.decide，验证未批准/拒绝/超时/无设备/掉线绝不调用 controlPlane.execute。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createPhoneControlTool } from '../index.js'
import { createApprovalBridge, riskOf, summarize } from '../lib/approval-bridge.js'
import { createStore } from '../lib/store.js'
import { createAlways } from '../lib/always.js'
import { registerRoutes } from '../lib/routes.js'
import { EventEmitter } from 'node:events'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-pc-e2e-'))
let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

/** 构造真实审批桥 + stub hub/controlPlane + 真实路由 handler。 */
function makeHarness(options = {}) {
  const config = {
    approvalTimeoutMs: options.timeoutMs ?? 50,
    approvalTimeoutRemoteMs: options.timeoutMs ?? 50,
    approvalTimeoutAutoAllow: options.autoAllow !== false,
    offlineGraceMs: options.graceMs ?? 0,
    alwaysScope: 'session',
  }
  const events = []
  const executeCalls = []
  let online = options.online ?? true
  let offlineHook = () => {}
  let onlineWaiters = []
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: (payload) => events.push(payload),
    sendTo: () => {},
    hasOnlineDevice: () => online,
    onlineDeviceIds: () => new Set(online ? ['dev_test'] : []),
    onceDeviceOnline: (hook) => {
      if (online) {
        hook()
        return () => {}
      }
      onlineWaiters.push(hook)
      return () => {
        onlineWaiters = onlineWaiters.filter((x) => x !== hook)
      }
    },
    onOffline: (hook) => {
      offlineHook = hook
    },
  }
  const log = () => {}
  const store = createStore(path.join(tmp, 'case-' + Math.random().toString(36).slice(2)))
  const always = createAlways({ store, config, log })
  const bridge = createApprovalBridge({
    config,
    hub,
    always,
    log,
    args: { take: () => undefined },
    origins: { originOf: () => 'local' },
  })
  const controlPlane = {
    execute: async (deviceId, instruction) => {
      executeCalls.push({ deviceId, instruction })
      return { status: 'ok', data: { echo: instruction.action }, error: undefined }
    },
    start: () => {},
    stop: () => {},
  }
  const tool = createPhoneControlTool({ bridge, controlPlane })
  let handler
  registerRoutes(
    {
      webServer: {
        register: ({ handler: h }) => {
          handler = h
          return () => {}
        },
      },
    },
    { config, hub, bridge, phoneControlTool: tool, controlPlane, log },
  )
  /** 走真实 HTTP 路由：POST /phone-control/invoke。 */
  const request = async (route, payload) => {
    const req = new EventEmitter()
    req.method = 'POST'
    req.url = '/plugins/dsh-mobile-bridge' + route
    req.headers = { host: '127.0.0.1' }
    req.socket = { remoteAddress: '127.0.0.1' }
    const res = {
      headers: {},
      writeHead: (status, headers) => {
        res.status = status
        Object.assign(res.headers, headers)
      },
      write: (chunk) => {
        res.body = (res.body ?? '') + chunk
      },
      end: (chunk) => {
        if (chunk !== undefined) res.body = (res.body ?? '') + chunk
        res.ended = true
      },
    }
    const pending = handler(req, res)
    req.emit('data', Buffer.from(JSON.stringify(payload)))
    req.emit('end')
    await pending
    return { status: res.status, body: JSON.parse(res.body ?? '{}') }
  }
  const approvalCard = () => events.filter((e) => e.type === 'approval').at(-1)?.request
  return {
    invoke: (args) => request('/phone-control/invoke', args),
    decide: (decision) => bridge.decide({ requestId: approvalCard()?.requestId, decision, deviceId: 'dev_test' }),
    approvalCard,
    executeCalls,
    goOffline: () => {
      online = false
      offlineHook()
    },
    riskOf,
    summarize,
  }
}

const args = { action: 'tap', payload: { selector: { by: 'text', value: '设置' } } }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// 直接调用工具对象（模拟未来 ctx.provide / 工具注册 API 的调用方）：
// 即使绕过 HTTP 路由，也必须经过同一道审批门。
await test('direct tool invoke also requires approval', async () => {
  const config = {
    approvalTimeoutMs: 40,
    approvalTimeoutRemoteMs: 40,
    offlineGraceMs: 0,
    alwaysScope: 'session',
  }
  const events = []
  const executeCalls = []
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: () => {},
    sendTo: () => {},
    hasOnlineDevice: () => true,
    onlineDeviceIds: () => new Set(['dev_test']),
    onceDeviceOnline: (hook) => {
      hook()
      return () => {}
    },
    onOffline: () => {},
  }
  const store = createStore(path.join(tmp, 'direct-' + Math.random().toString(36).slice(2)))
  const always = createAlways({ store, config, log: () => {} })
  const bridge = createApprovalBridge({
    config,
    hub,
    always,
    log: () => {},
    args: { take: () => undefined },
    origins: { originOf: () => 'local' },
  })
  const tool = createPhoneControlTool({
    bridge,
    controlPlane: {
      execute: async (_deviceId, instruction) => {
        executeCalls.push(instruction)
        return { status: 'ok', data: { echo: instruction.action } }
      },
    },
  })
  const pending = tool.invoke(args)
  await tick()
  const card = events.filter((e) => e.type === 'approval').at(-1)?.request
  assert.ok(card?.requestId)
  assert.equal(bridge.decide({ requestId: card.requestId, decision: 'once' }).outcome, 'allowed-once')
  assert.equal((await pending).status, 'ok')
  assert.equal(executeCalls.length, 1)
})

await test('card timeout → auto rejected (C-1: phone_control high risk), execute never called', async () => {
  const h = makeHarness({ timeoutMs: 40 })
  const { status, body } = await h.invoke(args)
  assert.equal(status, 200)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'approval-rejected')
  assert.equal(h.executeCalls.length, 0, '高危倒计时结束自动拒绝，指令不下发')
})

await test('card timeout with auto-allow disabled → still rejected (fail closed)', async () => {
  const h = makeHarness({ timeoutMs: 40, autoAllow: false })
  const { status, body } = await h.invoke(args)
  assert.equal(status, 200)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'approval-rejected')
  assert.equal(h.executeCalls.length, 0)
})

await test('decide once → execute called once, invoke returns its result', async () => {
  const h = makeHarness()
  const pending = h.invoke(args)
  await tick()
  const card = h.approvalCard()
  assert.ok(card?.requestId, 'approval card pushed to hub')
  assert.equal(card.toolName, 'phone_control')
  assert.equal(card.risk, 'high')
  assert.match(card.summary, /action: tap/)
  assert.match(card.summary, /selector: text 设置/)
  assert.equal(h.decide('once').outcome, 'allowed-once')
  const { body } = await pending
  assert.equal(body.ok, true)
  assert.equal(body.status, 'ok')
  assert.deepEqual(body.data, { echo: 'tap' })
  assert.equal(h.executeCalls.length, 1)
})

await test('decide reject → approval-rejected, execute never called', async () => {
  const h = makeHarness()
  const pending = h.invoke(args)
  await tick()
  h.decide('reject')
  const { body } = await pending
  assert.equal(body.error.code, 'approval-rejected')
  assert.equal(h.executeCalls.length, 0)
})

await test('decide always → rejected, execute never called', async () => {
  const h = makeHarness()
  const pending = h.invoke(args)
  await tick()
  const decision = h.decide('always')
  assert.equal(decision.ok, false)
  assert.equal(decision.error, 'always-not-allowed-for-phone-control')
  h.decide('once')
  const { body } = await pending
  assert.equal(body.status, 'ok')
  assert.equal(h.executeCalls.length, 1, '只有 once 才放行')
})

await test('no online device → approval-unavailable, execute never called', async () => {
  const h = makeHarness({ online: false })
  const { body } = await h.invoke(args)
  assert.equal(body.error.code, 'approval-unavailable')
  assert.equal(h.executeCalls.length, 0)
})

await test('device drops during approval → approval-unavailable, execute never called', async () => {
  const h = makeHarness({ timeoutMs: 100 })
  const pending = h.invoke(args)
  await tick()
  h.goOffline()
  const { body } = await pending
  assert.equal(body.error.code, 'approval-unavailable')
  assert.equal(h.executeCalls.length, 0)
})

await test('forbidden action → blocked before approval, no card, no execute', async () => {
  const h = makeHarness()
  const { body } = await h.invoke({ action: 'unlock_screen' })
  assert.equal(body.error.code, 'high-risk-action-blocked')
  assert.equal(h.approvalCard(), undefined)
  assert.equal(h.executeCalls.length, 0)
})

await test('previously-blocked action now allowed through approval', async () => {
  const h = makeHarness()
  const pending = h.invoke({ action: 'make_call', payload: { number: '10086' } })
  await tick()
  assert.ok(h.approvalCard(), 'make_call now shows approval card')
  h.decide('once')
  const { body } = await pending
  assert.equal(body.ok, true)
  assert.equal(h.executeCalls.length, 1)
})

console.log(`
${passed} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
