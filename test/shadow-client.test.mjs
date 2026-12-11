// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/shadow-client.js 单测：flag 注入、动词分级、-32007/-32008 的 resolve 语义。
 * 不碰网络：rpcFn 注入 fake，逐条断言 (port, method, params, options)。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CODE_CONFIRM_REQUIRED,
  CODE_HANDOFF_REQUIRED,
  DEFAULT_FOREGROUND_HINT,
  SENSITIVE_SHADOW_VERBS,
  SHADOW_VERBS,
  createShadowClient,
  createShadowStateTracker,
} from '../lib/shadow-client.js'
import { DaemonError, DEFAULT_DAEMON_PORT } from '../lib/shell-daemon.js'

/** 捕获调用的 fake rpc；每次返回给定 result（或按 method 定制的函数）。 */
function recordingRpc(result) {
  const calls = []
  const fn = async (port, method, params, options) => {
    calls.push({ port, method, params, options })
    if (typeof result === 'function') return result(method, params, options)
    if (result instanceof Error) throw result
    return result ?? { ok: true }
  }
  return { fn, calls }
}

const trackerOf = (events, options) => {
  const tracker = createShadowStateTracker(options)
  for (const event of events) tracker.ingest(event)
  return tracker
}

// ---- tracker ----

test('tracker 初值三个 flag 全 false（无事件＝不阻断，对齐 AC4.5 零误报）', () => {
  const tracker = createShadowStateTracker()
  assert.deepEqual(tracker.flags(), { secure: false, locked: false, foregroundSensitive: false })
  const snap = tracker.snapshot()
  assert.equal(snap.state, 'unknown')
  assert.equal(snap.screenEvents, 0)
})

test('screen off / dozing → locked true，且锁屏即视为 secure', () => {
  assert.equal(trackerOf([{ event: 'screen_state', payload: { state: 'off' } }]).flags().locked, true)
  assert.equal(trackerOf([{ event: 'screen_state', payload: { state: 'dozing' } }]).flags().locked, true)
  assert.equal(trackerOf([{ event: 'screen_state', payload: { state: 'off' } }]).flags().secure, true)
  // 亮屏后显式 locked:false 才回到未锁
  const tracker = trackerOf([
    { event: 'screen_state', payload: { state: 'off' } },
    { event: 'screen_state', payload: { state: 'on', locked: false, isInteractive: true } },
  ])
  assert.deepEqual(tracker.flags(), { secure: false, locked: false, foregroundSensitive: false })
})

test('isInteractive===false → locked（近似：非交互必然看不到结果）', () => {
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'on', isInteractive: false } }])
  assert.equal(tracker.flags().locked, true)
  assert.equal(tracker.flags().secure, true)
})

test('payload.locked=true 即使亮屏也透传为 locked', () => {
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'on', isInteractive: true, locked: true } }])
  assert.equal(tracker.flags().locked, true)
  assert.equal(tracker.flags().secure, true, 'locked ⇒ secure')
})

test('payload.secure=true 单独出现时不推导 locked', () => {
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'on', secure: true } }])
  assert.deepEqual(tracker.flags(), { secure: true, locked: false, foregroundSensitive: false })
})

test('foreground_app 命中敏感包 → foregroundSensitive（注入 fake isSensitivePackage）', () => {
  const tracker = trackerOf(
    [
      { event: 'foreground_app', payload: { packageName: 'com.example.safe', changed: true } },
      { event: 'foreground_app', payload: { packageName: 'com.tencent.mm', changed: true } },
    ],
    { isSensitivePackage: (pkg) => pkg === 'com.tencent.mm' },
  )
  assert.equal(tracker.flags().foregroundSensitive, true)
  assert.equal(tracker.snapshot().packageName, 'com.tencent.mm')
  // 回到安全包即解除
  tracker.ingest({ event: 'foreground_app', payload: { packageName: 'com.example.safe' } })
  assert.equal(tracker.flags().foregroundSensitive, false)
})

test('默认敏感判定来自 blocklist-guard（isBlockedPackage）', () => {
  const tracker = trackerOf([{ event: 'foreground_app', payload: { packageName: 'com.tencent.mm' } }])
  assert.equal(tracker.flags().foregroundSensitive, true)
})

test('判定函数返回非布尔时按 false 处理；未知事件与非布尔字段被忽略', () => {
  const tracker = trackerOf(
    [
      { event: 'battery_state', payload: { level: 10 } },
      { event: 'notification_posted', payload: { packageName: 'com.tencent.mm' } },
      { event: 'foreground_app', payload: { packageName: 'com.x.y' } },
      { event: 'screen_state', payload: { state: 'banana', locked: 'yes', secure: 1, isInteractive: 'no' } },
    ],
    { isSensitivePackage: () => 'truthy-not-boolean' },
  )
  assert.deepEqual(tracker.flags(), { secure: false, locked: false, foregroundSensitive: false })
  assert.equal(tracker.snapshot().state, 'unknown', '非法 state 不覆盖观测值')
  assert.equal(tracker.snapshot().screenEvents, 1)
  assert.equal(tracker.snapshot().ignoredEvents, 2)
})

test('ingest 接受 normalizeDeviceEvent 的信封形态（含 ts/dedupeKey）与垃圾输入', () => {
  const tracker = createShadowStateTracker()
  assert.equal(
    tracker.ingest({ event: 'screen_state', ts: 1, dedupeKey: 'abc', payload: { state: 'off', isInteractive: false } }),
    true,
  )
  assert.equal(tracker.flags().locked, true)
  assert.equal(tracker.ingest(null), false)
  assert.equal(tracker.ingest('nope'), false)
  assert.equal(tracker.ingest({ payload: { state: 'off' } }), false)
})

// ---- client：动词分级与 flag 注入 ----

test('createShadowClient 拒绝缺 flags() 的 tracker', () => {
  assert.throws(() => createShadowClient({}), TypeError)
  assert.throws(() => createShadowClient({ tracker: {} }), TypeError)
  assert.throws(() => createShadowClient({ tracker: { flags: 1 } }), TypeError)
})

test('敏感动词注入三个 flag，原参数原样透传', async () => {
  const { fn, calls } = recordingRpc({ ok: true })
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'on' } }])
  const client = createShadowClient({ tracker, rpc: fn })
  assert.deepEqual(SENSITIVE_SHADOW_VERBS, ['tap', 'swipe', 'type', 'press_key'])

  await client.tap({ displayId: 3, x: 10, y: 20 })
  await client.swipe({ x1: 1, y1: 2, x2: 3, y2: 4, durationMs: 120 })
  await client.type({ text: 'hello' })
  await client.pressKey({ key: 'back' })

  assert.deepEqual(calls.map((c) => c.method), ['tap', 'swipe', 'type', 'press_key'])
  for (const call of calls) {
    assert.deepEqual(
      { secure: call.params.secure, locked: call.params.locked, foregroundSensitive: call.params.foregroundSensitive },
      { secure: false, locked: false, foregroundSensitive: false },
      `${call.method} 必须显式带三个布尔`,
    )
    for (const key of ['secure', 'locked', 'foregroundSensitive']) {
      assert.equal(typeof call.params[key], 'boolean', `${call.method}.${key} 必须是布尔`)
    }
  }
  assert.equal(calls[0].params.displayId, 3)
  assert.equal(calls[0].params.x, 10)
  assert.equal(calls[1].params.durationMs, 120)
  assert.equal(calls[2].params.text, 'hello')
  assert.equal(calls[3].params.key, 'back')
})

test('SAFE 动词 params 不含 flag', async () => {
  const { fn, calls } = recordingRpc({ ok: true })
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'off' } }])
  const client = createShadowClient({ tracker, rpc: fn })

  await client.displayList()
  await client.screenshot({ displayId: 2 })
  await client.uiTree({ displayId: 2 })
  await client.status()
  await client.handoffToMain('user_should_finish')

  for (const call of calls) {
    for (const key of ['secure', 'locked', 'foregroundSensitive']) {
      assert.equal(call.params[key], undefined, `${call.method} 不该带 ${key}`)
    }
  }
  assert.deepEqual(calls.map((c) => c.method), ['display_list', 'screenshot', 'ui_tree', 'status', 'handoff_to_main'])
  assert.deepEqual(calls[1].params, { displayId: 2 })
})

test('screen off → 锁屏 flag 被注入到 tap', async () => {
  const { fn, calls } = recordingRpc({ ok: true })
  const client = createShadowClient({ tracker: trackerOf([{ event: 'screen_state', payload: { state: 'off' } }]), rpc: fn })
  await client.tap({ x: 1, y: 2 })
  assert.equal(calls[0].params.locked, true)
  assert.equal(calls[0].params.secure, true)
})

test('foreground_app 敏感包 → foregroundSensitive 被注入', async () => {
  const { fn, calls } = recordingRpc({ ok: true })
  const tracker = trackerOf([{ event: 'foreground_app', payload: { packageName: 'com.tencent.mm' } }])
  const client = createShadowClient({ tracker, rpc: fn })
  await client.type({ text: 'x' })
  assert.equal(calls[0].params.foregroundSensitive, true)
  assert.equal(calls[0].params.locked, false)
})

test('port/token/host/timeoutMs 透传给 rpc options，缺省端口 43110', async () => {
  const plain = recordingRpc({ ok: true })
  await createShadowClient({ tracker: createShadowStateTracker(), rpc: plain.fn }).status()
  assert.equal(plain.calls[0].port, DEFAULT_DAEMON_PORT)
  assert.equal(plain.calls[0].port, 43110)
  assert.deepEqual(plain.calls[0].options, {}, '未配置的透传项不出现在 options 里')

  const { fn, calls } = recordingRpc({ ok: true })
  const client = createShadowClient({ tracker: createShadowStateTracker(), rpc: fn, port: 43999, token: 't'.repeat(64), host: '127.0.0.1', timeoutMs: 1234 })
  await client.displayList()
  assert.equal(calls[0].port, 43999)
  assert.deepEqual(calls[0].options, { token: 't'.repeat(64), host: '127.0.0.1', timeoutMs: 1234 })
})

// ---- client：错误码语义 ----

test('-32007 → 调 onHandoff（verb/data/flags）并 resolve 交还对象，rpcFn 只被调一次', async () => {
  const handoff = []
  const daemonData = { hint: 'activate_main_activity', verb: 'tap', secure: true, locked: true, foreground_sensitive: false }
  const { fn, calls } = recordingRpc(() => {
    throw new DaemonError('rpc', 'handoff_required', { code: CODE_HANDOFF_REQUIRED, message: 'handoff_required', data: daemonData })
  })
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'off' } }])
  const client = createShadowClient({ tracker, rpc: fn, onHandoff: async (info) => handoff.push(info) })

  const result = await client.tap({ x: 5, y: 6 })
  assert.equal(calls.length, 1, '交还后不得重试注入')
  assert.equal(handoff.length, 1)
  assert.equal(handoff[0].verb, 'tap')
  assert.deepEqual(handoff[0].data, daemonData)
  assert.deepEqual(handoff[0].flags, { secure: true, locked: true, foregroundSensitive: false })
  assert.deepEqual(result, {
    ok: false,
    handoff: true,
    code: -32007,
    verb: 'tap',
    data: daemonData,
    foregroundHint: DEFAULT_FOREGROUND_HINT,
  })
  assert.equal(result.handoffError, undefined)
})

test('-32007 缺 data 时补默认 hint 且 data 为 {}', async () => {
  const { fn } = recordingRpc(() => {
    throw new DaemonError('rpc', 'handoff_required', { code: CODE_HANDOFF_REQUIRED, message: 'handoff_required' })
  })
  const result = await createShadowClient({ tracker: createShadowStateTracker(), rpc: fn }).swipe({})
  assert.deepEqual(result.data, {})
  assert.equal(result.foregroundHint, 'activate_main_activity')
  assert.equal(result.code, CODE_HANDOFF_REQUIRED)
})

test('-32007 时 onHandoff 抛错不冒泡，错误文本挂在 handoffError', async () => {
  const { fn } = recordingRpc(() => {
    throw new DaemonError('rpc', 'handoff_required', { code: CODE_HANDOFF_REQUIRED, data: { hint: 'activate_main_activity' } })
  })
  const result = await createShadowClient({
    tracker: createShadowStateTracker(),
    rpc: fn,
    onHandoff: async () => {
      throw new Error('notify channel down')
    },
  }).pressKey({ key: 'home' })
  assert.equal(result.ok, false)
  assert.equal(result.handoff, true)
  assert.equal(result.handoffError, 'notify channel down')
})

test('-32008 → resolve confirmRequired，不调 onHandoff', async () => {
  let onHandoffCalls = 0
  const daemonData = { hint: 'activate_main_activity', verb: 'type', first_in_app_action: true, label_sensitive: false }
  const { fn } = recordingRpc(() => {
    throw new DaemonError('rpc', 'confirm_required', { code: CODE_CONFIRM_REQUIRED, message: 'confirm_required', data: daemonData })
  })
  const client = createShadowClient({
    tracker: createShadowStateTracker(),
    rpc: fn,
    onHandoff: async () => {
      onHandoffCalls += 1
    },
  })
  const result = await client.type({ text: 'x' })
  assert.deepEqual(result, { ok: false, confirmRequired: true, code: -32008, verb: 'type', data: daemonData })
  assert.equal(onHandoffCalls, 0)
})

test('其它错误码与非 DaemonError 一律 reject', async () => {
  for (const error of [
    new DaemonError('rpc', 'method_not_found', { code: -32601, message: 'method_not_found' }),
    new DaemonError('rpc', 'invalid_params', { code: -32602, message: 'invalid_params' }),
    new DaemonError('rpc', 'forbidden_verb', { code: -32009, message: 'forbidden_verb' }),
    new DaemonError('connect', 'daemon unreachable: ECONNREFUSED'),
    new Error('boom'),
  ]) {
    const { fn } = recordingRpc(() => {
      throw error
    })
    const client = createShadowClient({
      tracker: createShadowStateTracker(),
      rpc: fn,
      onHandoff: async () => {
        throw new Error('onHandoff must not run')
      },
    })
    await assert.rejects(() => client.tap({ x: 1, y: 1 }), (thrown) => thrown === error)
    await assert.rejects(() => client.status(), (thrown) => thrown === error)
  }
})

test('成功时原样 resolve 守护 result', async () => {
  const payload = { ok: true, displays: [{ id: 2, name: 'shadow' }] }
  const { fn } = recordingRpc(payload)
  const client = createShadowClient({ tracker: createShadowStateTracker(), rpc: fn })
  assert.equal(await client.displayList(), payload)
})

// ---- handoffToMain / call 逃生舱 ----

test('handoffToMain 走 handoff_to_main，params 只有 reason，不带 flag', async () => {
  const { fn, calls } = recordingRpc({ ok: true, handoff: true })
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'off' } }])
  const client = createShadowClient({ tracker, rpc: fn })
  const result = await client.handoffToMain('daemon_refused_tap')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, 'handoff_to_main')
  assert.deepEqual(calls[0].params, { reason: 'daemon_refused_tap' })
  assert.equal(result.handoff, true)

  await client.handoffToMain()
  assert.deepEqual(calls[1].params, {}, 'reason 可选')
})

test('call() 逃生舱按名册分派：敏感动词加 flag，名册外抛 TypeError', async () => {
  const { fn, calls } = recordingRpc({ ok: true })
  const tracker = trackerOf([{ event: 'screen_state', payload: { state: 'off' } }])
  const client = createShadowClient({ tracker, rpc: fn })
  await client.call('press_key', { key: 'enter' })
  assert.equal(calls[0].method, 'press_key')
  assert.equal(calls[0].params.locked, true)
  await client.call('handoff_to_main', { reason: 'x' })
  assert.equal(calls[1].params.locked, undefined)
  assert.throws(() => client.call('make_call', {}), TypeError)
  assert.equal(calls.length, 2)
})

test('名册完整性：9 个动词，client 方法与之一一对应', () => {
  assert.equal(SHADOW_VERBS.length, 9)
  const client = createShadowClient({ tracker: createShadowStateTracker(), rpc: async () => ({}) })
  const exposed = new Set(['displayList', 'tap', 'swipe', 'type', 'pressKey', 'screenshot', 'uiTree', 'status', 'handoffToMain'])
  for (const name of exposed) assert.equal(typeof client[name], 'function', name)
  assert.equal(exposed.size, SHADOW_VERBS.length)
})
