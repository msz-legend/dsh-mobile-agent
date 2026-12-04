// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 审批桥接模块的行为测试（不依赖宿主进程，直接驱动模块）。
// 覆盖：once / reject / always(参数 pattern) / 超时 fail closed / 无设备时远程 vs 本地分流。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createAlways } from '../lib/always.js'
import { createApprovalBridge } from '../lib/approval-bridge.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-test-'))
const store = createStore(tmp)
const logs = []
const log = (...parts) => logs.push(parts.join(' '))

function makeHarness(options = {}) {
  const config = {
    approvalTimeoutMs: options.timeoutMs ?? 5000,
    approvalTimeoutRemoteMs: options.timeoutMs ?? 5000,
    offlineGraceMs: options.graceMs ?? 0,
    alwaysScope: options.scope ?? 'session',
    approvalTimeoutAutoAllow: options.autoAllow !== false,
  }
  const events = []
  let online = options.online ?? true
  let offlineHook = () => {}
  let onlineWaiters = []
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: (payload) => events.push(payload),
    sendTo: () => {},
    hasOnlineDevice: () => online,
    onlineDeviceIds: () => new Set(online ? ['dev_test'] : []),
    onOffline: (hook) => {
      offlineHook = hook
    },
    onceDeviceOnline: (hook) => {
      if (online) {
        hook()
        return () => {}
      }
      onlineWaiters.push(hook)
      return () => {
        onlineWaiters = onlineWaiters.filter((entry) => entry !== hook)
      }
    },
  }
  const always = createAlways({ store, config, log })
  const origins = { originOf: (id) => (options.remote?.includes(String(id)) ? 'remote' : 'local') }
  const args = { take: () => options.observed }
  const dispatches = []
  const notify = options.notify === false
    ? undefined
    : { dispatch: async (payload) => dispatches.push(payload) }
  const bridge = createApprovalBridge({
    config, hub, always, args, origins, log, now: Date.now, notify,
    getTitle: options.getTitle,
    timeoutMsOf: options.timeoutMsOf,
    isPhoneModeEnabled: (sessionId) => options.phoneMode === true
      && (!Array.isArray(options.phoneModeSessions) || options.phoneModeSessions.includes(String(sessionId))),
  })
  return {
    bridge,
    events,
    dispatches,
    always,
    setOnline: (value) => {
      online = value
      if (value) {
        const waiters = onlineWaiters
        onlineWaiters = []
        for (const waiter of waiters) waiter()
      }
    },
    goOffline: () => {
      online = false
      offlineHook()
    },
  }
}

const approvalOf = (events) => events.filter((event) => event.type === 'approval').at(-1)?.request

const req = (overrides = {}) => ({
  agent: { id: 'session-x' },
  toolName: 'bash',
  callId: 'call-1',
  ...overrides,
})

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

// 1) once → allowed-once
await test('once → allowed-once', async () => {
  const h = makeHarness({ observed: { args: { command: 'git status' }, tool: 'bash' } })
  const pending = h.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(h.events)
  assert.ok(request?.requestId, 'approval pushed to device')
  assert.equal(request.pattern.label, 'bash · git status *', 'pattern preview derived from args')
  const result = h.bridge.decide({ requestId: request.requestId, decision: 'once', deviceId: 'dev_test' })
  assert.equal(result.outcome, 'allowed-once')
  assert.equal(await pending, 'allowed-once')
})

// 2) reject → rejected
await test('reject → rejected', async () => {
  const h = makeHarness()
  const pending = h.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(h.events)
  h.bridge.decide({ requestId: request.requestId, decision: 'reject' })
  assert.equal(await pending, 'rejected')
})

// 3) always → 对宿主 allowed-once，且规则被记住、第二次不再打扰
await test('always → allowed-once + remembered rule short-circuits', async () => {
  const h = makeHarness({ scope: 'session', observed: { args: { command: 'git status' }, tool: 'bash' } })
  const first = h.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(h.events)
  const result = h.bridge.decide({ requestId: request.requestId, decision: 'always' })
  assert.equal(result.outcome, 'allowed-once', '宿主词表只有 allowed-once')
  assert.equal(await first, 'allowed-once')
  assert.equal(h.always.list().length, 1, '规则已保存')
  const before = h.events.length
  const second = await h.bridge.handler(req({ callId: 'call-2' }), async () => 'next-value')
  assert.equal(second, 'allowed-once', '命中规则直接放行')
  assert.equal(h.events.length, before, '命中规则时不再向任何端推送卡片')
})

// 4) 审批卡倒计时走完 → allowed-once（用户 2026-11-28 决定：自动按「仅本次」通过）
await test('card timeout → allowed-once (auto-allow)', async () => {
  const h = makeHarness({ timeoutMs: 40 })
  const outcome = await h.bridge.handler(req(), async () => 'next-value')
  assert.equal(outcome, 'allowed-once')
})

// 4b) approvalTimeoutAutoAllow:false 可退回 fail-closed（保留开关）
await test('card timeout with auto-allow disabled → unavailable (fail closed)', async () => {
  const h = makeHarness({ timeoutMs: 40, autoAllow: false })
  const outcome = await h.bridge.handler(req(), async () => 'next-value')
  assert.equal(outcome, 'unavailable')
})

// 4c) 动态超时覆盖：timeoutMsOf 的返回值同时作用于卡片展示与 timer（手机模式 5s 的基础）
await test('dynamic timeout override applies to card and timer', async () => {
  let observed
  const h = makeHarness({
    timeoutMs: 60_000,
    timeoutMsOf: (ctx) => {
      observed = ctx
      return 30
    },
  })
  const pending = h.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(h.events)
  assert.equal(request.timeoutMs, 30, '卡片 timeoutMs 使用覆盖值')
  assert.equal(request.expiresAt - request.issuedAt, 30, 'expiresAt 同步覆盖值')
  assert.equal(observed.baseTimeoutMs, 60_000, '回调收到配置基准值')
  assert.equal(observed.toolName, 'bash')
  assert.equal(await pending, 'allowed-once', 'timer 按覆盖值走完自动放行')
})

// 4e) 手机模式开启：非 C3 动作自动放行，不推审批卡
await test('phone mode on auto-approves tap without an approval card', async () => {
  const h = makeHarness({ phoneMode: true })
  const outcome = await h.bridge.requestDeviceApproval({
    toolName: 'phone_control',
    args: { action: 'tap', payload: { x: 10, y: 20 } },
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(approvalOf(h.events), undefined, 'no card should be pushed')
})

// 4f) run_plan 也已在校验层拆步，手机模式开启时整组直接放行
await test('phone mode on auto-approves run_plan', async () => {
  const h = makeHarness({ phoneMode: true })
  const outcome = await h.bridge.requestDeviceApproval({
    toolName: 'phone_control',
    args: { action: 'run_plan', steps: [{ cap: 'get_state', args: {} }] },
  })
  assert.equal(outcome, 'allowed-once')
  assert.equal(approvalOf(h.events), undefined)
})

// 4g) C3 高危动作绝不自动放行，也不进入审批
await test('phone mode on rejects C3 actions without an approval card', async () => {
  const h = makeHarness({ phoneMode: true })
  const outcome = await h.bridge.requestDeviceApproval({
    toolName: 'phone_control',
    args: { action: 'delete_files', payload: { path: '/sdcard/DCIM' } },
  })
  assert.equal(outcome, 'rejected')
  assert.equal(approvalOf(h.events), undefined)
})

// 4h) 手机模式关闭：仍逐条审批
await test('phone mode off still requires a card and decision', async () => {
  const h = makeHarness({ phoneMode: false })
  const pending = h.bridge.requestDeviceApproval({
    toolName: 'phone_control',
    args: { action: 'tap', payload: { x: 10, y: 20 } },
  })
  const request = await new Promise((resolve) => setImmediate(() => resolve(approvalOf(h.events))))
  assert.ok(request?.requestId, 'card must be pushed when phone mode is off')
  h.bridge.decide(request.requestId, 'once')
  assert.equal(await pending, 'allowed-once')
})

// 4i) 新工具表面：原子读工具从 approval/request waterfall 到达时也必须自动放行
await test('phone mode on auto-approves atomic read tools without an approval card', async () => {
  for (const toolName of ['phone_get_state', 'phone_get_ui_tree', 'phone_screenshot', 'phone_observe']) {
    const h = makeHarness({ phoneMode: true, observed: { args: { deviceId: 'dev_test' } } })
    const outcome = await h.bridge.handler(
      req({ toolName, callId: `call-${toolName}` }),
      async () => 'next-value',
    )
    assert.equal(outcome, 'allowed-once', `${toolName} should be auto-approved`)
    assert.equal(approvalOf(h.events), undefined, `${toolName} must not push an approval card`)
  }
})

// 4j) 原子写工具用受控映射放行；模型塞入的 action 字段不能改写原子工具语义
await test('phone mode on auto-approves atomic tap via controlled action mapping', async () => {
  const h = makeHarness({ phoneMode: true, observed: { args: { x: 10, y: 20, action: 'delete_files' } } })
  const outcome = await h.bridge.handler(req({ toolName: 'phone_tap', callId: 'call-atomic-tap' }), async () => 'next-value')
  assert.equal(outcome, 'allowed-once', 'phone_tap maps to tap, not the spoofed action')
  assert.equal(approvalOf(h.events), undefined)
})

// 4k) 手机模式仍是会话级：只有开启会话的原子工具自动放行
await test('phone mode auto-approval for atomic tools is session-scoped', async () => {
  const on = makeHarness({ phoneMode: true, phoneModeSessions: ['session-x'], observed: { args: {} } })
  assert.equal(await on.bridge.handler(req({ toolName: 'phone_get_state' }), async () => 'next-value'), 'allowed-once')
  assert.equal(approvalOf(on.events), undefined)

  const off = makeHarness({ phoneMode: true, phoneModeSessions: ['another-session'], observed: { args: {} } })
  const pending = off.bridge.handler(req({ toolName: 'phone_get_state' }), async () => 'next-value')
  const request = await new Promise((resolve) => setImmediate(() => resolve(approvalOf(off.events))))
  assert.ok(request?.requestId, 'other session still needs a card')
  off.bridge.decide(request.requestId, 'once')
  assert.equal(await pending, 'allowed-once')
})

await test('invalid dynamic timeout falls back to base', async () => {
  const h = makeHarness({ timeoutMs: 40, timeoutMsOf: () => NaN })
  const pending = h.bridge.handler(req(), async () => 'next-value')
  assert.equal(approvalOf(h.events).timeoutMs, 40)
  assert.equal(await pending, 'allowed-once')
})

// 5) 无设备 + 远程会话 → unavailable，绝不 next() 静默放行
await test('no device + remote session → unavailable (no delegation)', async () => {
  let nextCalled = false
  const h = makeHarness({ online: false, remote: ['session-remote'] })
  const outcome = await h.bridge.handler(req({ agent: { id: 'session-remote' } }), async () => {
    nextCalled = true
    return 'allowed-once'
  })
  assert.equal(outcome, 'unavailable')
  assert.equal(nextCalled, false, '远程会话不得交还桌面放行')
})

// 6) 无设备 + 本地会话 → 交还桌面（next()）
await test('no device + local session → delegates to desktop', async () => {
  let nextCalled = false
  const h = makeHarness({ online: false })
  const outcome = await h.bridge.handler(req(), async () => {
    nextCalled = true
    return 'allowed-once'
  })
  assert.equal(nextCalled, true)
  assert.equal(outcome, 'allowed-once')
})

// 7) 等待期间设备掉线：远程 → fail closed；本地 → 交还桌面
await test('device drops mid-wait: remote fails closed, local delegates', async () => {
  const remote = makeHarness({ remote: ['session-remote'] })
  const remotePending = remote.bridge.handler(req({ agent: { id: 'session-remote' } }), async () => 'allowed-once')
  remote.goOffline()
  assert.equal(await remotePending, 'unavailable')

  const local = makeHarness()
  const localPending = local.bridge.handler(req(), async () => 'allowed-once')
  local.goOffline()
  assert.equal(await localPending, 'allowed-once')
})

// 8) 未知 requestId / 重复决策
await test('unknown or duplicate decision is rejected safely', async () => {
  const h = makeHarness()
  assert.equal(h.bridge.decide({ requestId: 'nope', decision: 'once' }).ok, false)
  const pending = h.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(h.events)
  assert.equal(h.bridge.decide({ requestId: request.requestId, decision: 'once' }).ok, true)
  await pending
  assert.equal(h.bridge.decide({ requestId: request.requestId, decision: 'reject' }).ok, false)
})

// 9) 参数不可得时退化为「仅工具名」规则，并如实标注
await test('unrecognized args degrade to tool-only rule', async () => {
  const h = makeHarness({ observed: { args: { foo: 'bar' }, tool: 'mystery' } })
  const pending = h.bridge.handler(req({ toolName: 'mystery', callId: 'call-9' }), async () => 'next-value')
  const request = approvalOf(h.events)
  assert.equal(request.pattern.key, 'tool:mystery')
  h.bridge.decide({ requestId: request.requestId, decision: 'always' })
  await pending
  const rules = h.always.list()
  assert.equal(rules.at(-1).label.includes('仅工具名'), true)
})

// 10) 离线宽限：设备在宽限期内回来 → 卡片照常推送，远程会话也能正常放行
await test('offline grace: device reconnects within grace → approval pushed and decidable', async () => {
  const h = makeHarness({ online: false, graceMs: 300, remote: ['session-remote'] })
  const pending = h.bridge.handler(req({ agent: { id: 'session-remote' } }), async () => 'allowed-once')
  assert.equal(h.events.filter((event) => event.type === 'approval').length, 0, '宽限期内未推送卡片')
  h.setOnline(true)
  const request = approvalOf(h.events)
  assert.ok(request, '设备重连后推送卡片')
  h.bridge.decide({ requestId: request.requestId, decision: 'once', deviceId: 'dev_test' })
  assert.equal(await pending, 'allowed-once', '远程会话在人回来后正常放行')
})

// 11) 离线宽限到期仍无设备：远程 fail closed，本地交还桌面（原语义不变）
await test('offline grace expiry: remote fails closed, local delegates', async () => {
  let nextCalled = false
  const remote = makeHarness({ online: false, graceMs: 30, remote: ['session-remote'] })
  const remoteOutcome = await remote.bridge.handler(req({ agent: { id: 'session-remote' } }), async () => {
    nextCalled = true
    return 'allowed-once'
  })
  assert.equal(remoteOutcome, 'unavailable')
  assert.equal(nextCalled, false)

  nextCalled = false
  const local = makeHarness({ online: false, graceMs: 30 })
  const localOutcome = await local.bridge.handler(req(), async () => {
    nextCalled = true
    return 'allowed-once'
  })
  assert.equal(localOutcome, 'allowed-once')
  assert.equal(nextCalled, true)
})

// 12) 宽限期内宿主取消 → cancelled，不再等设备
await test('abort during grace resolves cancelled immediately', async () => {
  const controller = new AbortController()
  const h = makeHarness({ online: false, graceMs: 5000 })
  const pending = h.bridge.handler(req({ signal: controller.signal }), async () => 'next-value')
  controller.abort()
  assert.equal(await pending, 'cancelled')
})

// 13) SSE 重连回放：未决卡片原样补发，已决不发
// （独立 session：共享 store 里测试 3 落过 session-x 的 always 规则，会短路掉本次推送）
await test('replayRequests re-sends pending cards verbatim, skips settled ones', async () => {
  const h = makeHarness({ observed: { args: { command: 'git status' }, tool: 'bash' } })
  const pending = h.bridge.handler(req({ agent: { id: 'session-replay' } }), async () => 'next-value')
  const request = approvalOf(h.events)
  const replayed = []
  h.bridge.replayRequests((payload) => replayed.push(payload))
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].type, 'approval')
  assert.equal(replayed[0].request.requestId, request.requestId)
  assert.equal(replayed[0].request.pattern.label, request.pattern.label, '原样回放')
  h.bridge.decide({ requestId: request.requestId, decision: 'once' })
  await pending
  const after = []
  h.bridge.replayRequests((payload) => after.push(payload))
  assert.equal(after.length, 0, '已决审批不回放')
})

// 14) 会话名称：getTitle 命中时卡片与外推通知都带名称；未命中时保持旧文案
await test('session title flows into approval card and external push', async () => {
  const named = makeHarness({
    getTitle: (id) => (id === 'session-x' ? '重构缓存层' : undefined),
    observed: { args: { command: 'git push' }, tool: 'bash' },
  })
  const pending = named.bridge.handler(req(), async () => 'next-value')
  const request = approvalOf(named.events)
  assert.equal(request.sessionTitle, '重构缓存层', '卡片请求带会话名称')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const push = named.dispatches.at(-1)
  assert.ok(push, '外部通知已发出')
  assert.equal(push.title, '工具审批')
  assert.equal(push.body, '会话「重构缓存层」有工具调用等待你的审批：bash')
  named.bridge.decide({ requestId: request.requestId, decision: 'once' })
  await pending
})

await test('approval push falls back to legacy body without a title', async () => {
  const plain = makeHarness({ observed: { args: { command: 'ls' }, tool: 'bash' } })
  const pending = plain.bridge.handler(req({ agent: { id: 'session-untitled' } }), async () => 'next-value')
  const request = approvalOf(plain.events)
  assert.equal(request.sessionTitle, undefined)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(plain.dispatches.at(-1).body, '有工具调用等待你的审批：bash')
  plain.bridge.decide({ requestId: request.requestId, decision: 'once' })
  await pending
})

await test('a throwing getTitle never breaks the approval flow', async () => {
  const hostile = makeHarness({
    getTitle: () => {
      throw new Error('boom')
    },
    observed: { args: { command: 'ls' }, tool: 'bash' },
  })
  const pending = hostile.bridge.handler(req({ agent: { id: 'session-hostile' } }), async () => 'next-value')
  const request = approvalOf(hostile.events)
  assert.equal(request.sessionTitle, undefined)
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(hostile.dispatches.at(-1).body, '有工具调用等待你的审批：bash')
  hostile.bridge.decide({ requestId: request.requestId, decision: 'once' })
  await pending
})

await test('phone_control approval request marks noAlways for the UI', async () => {
  const h = makeHarness({ observed: { args: { action: 'get_ui_tree' }, tool: 'phone_control' } })
  const pending = h.bridge.requestDeviceApproval({
    toolName: 'phone_control',
    args: { action: 'get_ui_tree' },
    sessionId: 'session-noalways-phone',
  })
  const request = approvalOf(h.events)
  assert.ok(request?.requestId, 'approval pushed to device')
  assert.equal(request.noAlways, true, 'phone_control requests carry noAlways=true so the UI hides 始终允许')
  h.bridge.decide({ requestId: request.requestId, decision: 'once', deviceId: 'dev_test' })
  assert.equal(await pending, 'allowed-once')
})

await test('ordinary tool approval does not mark noAlways', async () => {
  const h = makeHarness({ observed: { args: { command: 'print distinct' }, tool: 'bash' } })
  const pending = h.bridge.handler(req({ agent: { id: 'session-noalways-ordinary' } }), async () => 'next-value')
  const request = approvalOf(h.events)
  assert.equal(request.noAlways, false, 'ordinary tools keep the 始终允许 option')
  h.bridge.decide({ requestId: request.requestId, decision: 'once' })
  await pending
})

console.log(`\n${passed} checks passed`)
fs.rmSync(tmp, { recursive: true, force: true })
