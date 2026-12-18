// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机活动轨迹采集器测试：按会话暂存实际操作，轮次正常完成时提取一次，
 * 非完成/只读轮次丢弃，观察者异常绝不外泄到宿主事件流。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { createPhoneActivityTracker } from '../lib/phone-activity-tracker.js'

const session = (id, origin) => ({ id, header: origin === undefined ? {} : { origin } })

const collector = () => {
  const calls = []
  return {
    calls,
    onExtract: (payload) => {
      calls.push(payload)
    },
  }
}

const tap = (overrides = {}) => ({
  sessionId: 's1',
  tool: 'phone_tap',
  action: 'tap',
  status: 'ok',
  payload: { x: 10, y: 20 },
  ...overrides,
})

test('PAT1: a successful action is extracted once when the turn completes', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 's1')
  assert.equal(calls[0].turn, '2')
  assert.equal(calls[0].trace.entries.length, 1)
  assert.equal(calls[0].trace.entries[0].action, 'tap')
})

test('PAT2: read-only observations alone never trigger extraction', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record({ sessionId: 's1', tool: 'phone_get_ui_tree', action: 'get_ui_tree', status: 'ok' })
  tracker.record({ sessionId: 's1', tool: 'phone_observe', action: 'observe', status: 'ok' })
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})

test('PAT3: an aborted turn discards the buffer', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.equal(calls.length, 0)
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})

test('PAT4: subagent sessions are ignored entirely', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.handle(session('s1', 'subagent'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})

test('PAT5: the same turn is only extracted once', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  tracker.record(tap())
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 1)
})

test('PAT6: the buffer resets between turns', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  tracker.record(tap({ tool: 'phone_back', action: 'back', payload: undefined }))
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].trace.entries.length, 1)
  assert.equal(calls[1].trace.entries[0].action, 'back')
})

test('PAT7: a throwing or rejecting extractor never escapes the event handler', () => {
  const tracker = createPhoneActivityTracker({
    onExtract: () => {
      throw new Error('db down')
    },
  })
  tracker.record(tap())
  assert.doesNotThrow(() =>
    tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  )

  const rejecting = createPhoneActivityTracker({ onExtract: async () => Promise.reject(new Error('boom')) })
  rejecting.record(tap())
  assert.doesNotThrow(() =>
    rejecting.handle(session('s2'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }),
  )
})

test('PAT8: failed executions never count as a successful action', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap({ status: 'error', errorCode: 'device_offline' }))
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})

test('PAT9: a run_plan entry counts only when it holds a real (non read-only) step', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record({
    sessionId: 's1',
    tool: 'phone_control',
    action: 'run_plan',
    status: 'ok',
    plan: { steps: [{ cap: 'get_ui_tree', args: {} }] },
  })
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)

  tracker.record({
    sessionId: 's1',
    tool: 'phone_control',
    action: 'run_plan',
    status: 'ok',
    plan: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
  })
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].trace.entries[0].plan.steps[0].cap, 'tap')
})

test('PAT10: the buffer is bounded per session', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  for (let index = 0; index < 200; index += 1) tracker.record(tap({ payload: { x: index, y: 0 } }))
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 1)
  assert.ok(calls[0].trace.entries.length <= 32)
  // 保留最近的动作，丢弃最早的
  assert.equal(calls[0].trace.entries.at(-1).payload.x, 199)
})

test('PAT11: records for unknown or missing sessions are ignored', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap({ sessionId: '' }))
  tracker.record(tap({ sessionId: undefined }))
  tracker.handle(session(''), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  tracker.handle({ header: {} }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})

test('PAT12: dispose clears pending buffers and stops extraction', async () => {
  const { calls, onExtract } = collector()
  const tracker = createPhoneActivityTracker({ onExtract })
  tracker.record(tap())
  tracker.dispose()
  tracker.handle(session('s1'), { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(calls.length, 0)
})
