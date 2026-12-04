// SPDX-License-Identifier: Apache-2.0
import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createFlowRunner } from '../lib/flow-runner.js'

test('flow reports separate monotonic approval and execution latency without bypassing approval', async () => {
  let executions = 0
  let decision = 'allowed-once'
  const runner = createFlowRunner({
    bridge: { requestDeviceApproval: async () => { await delay(20); return decision } },
    controlPlane: { execute: async () => { executions++; await delay(20); return { status: 'ok', data: { results: [] } } } },
  })
  const request = { plan: { steps: [{ cap: 'get_state', args: {} }] }, deviceId: 'device' }
  const result = await runner.run(request)
  assert.equal(result.status, 'ok')
  assert.ok(result.timings.approvalMs >= 10)
  assert.ok(result.timings.executionMs >= 10)
  assert.ok(result.timings.totalMs >= result.timings.approvalMs + result.timings.executionMs)
  decision = 'rejected'
  const rejected = await runner.run(request)
  assert.equal(rejected.error.code, 'approval-rejected')
  assert.equal(rejected.timings.executionMs, 0)
  assert.equal(executions, 1)
})

test('flow rejects screenshot and observe before approval or dispatch', async () => {
  let calls = 0
  const runner = createFlowRunner({
    bridge: { requestDeviceApproval: async () => { calls++; return 'allowed-once' } },
    controlPlane: { execute: async () => { calls++; return { status: 'ok' } } },
  })
  for (const cap of ['screenshot', 'observe']) {
    const result = await runner.run({ plan: { steps: [{ cap: 'get_state' }, { cap }] }, deviceId: 'device' })
    assert.equal(result.status, 'error')
    assert.equal(result.error.code, 'c2-cap-blocked')
    assert.match(result.error.message, new RegExp(cap))
  }
  assert.equal(calls, 0)
})

test('flow reports failed steps even when transport reports success', async () => {
  const runner = createFlowRunner({
    bridge: { requestDeviceApproval: async () => 'allowed-once' },
    controlPlane: { execute: async () => ({ status: 'ok', data: { results: [
      { status: 'error', code: 'permission_lost', message: 'unavailable' },
      { status: 'ok', data: {} },
    ] } }) },
  })
  const result = await runner.run({ plan: { on_failure: 'continue', steps: [{ cap: 'get_state' }, { cap: 'back' }] }, deviceId: 'device' })
  assert.equal(result.status, 'error')
  assert.match(result.summary, /failed/)
  assert.equal(result.data.results[0].code, 'permission_lost')
  assert.equal(result.data.results.length, 2)
})

test('flow does not report timeout or cancellation as completed', async () => {
  for (const status of ['timeout', 'cancelled']) {
    const runner = createFlowRunner({
      bridge: { requestDeviceApproval: async () => 'allowed-once' },
      controlPlane: { execute: async () => ({ status }) },
    })
    const result = await runner.run({ plan: { steps: [{ cap: 'get_state' }] }, deviceId: 'device' })
    assert.equal(result.status, status)
    assert.match(result.summary, /failed/)
  }
})

test('flow blocks C3 before approval and dispatch', async () => {
  let calls = 0
  const runner = createFlowRunner({
    bridge: { requestDeviceApproval: async () => { calls++; return 'allowed-once' } },
    controlPlane: { execute: async () => { calls++; return { status: 'ok' } } },
  })
  const result = await runner.run({ plan: { steps: [{ cap: 'make_call', args: { number: '123' } }] }, deviceId: 'device' })
  assert.equal(result.error.code, 'c3-cap-blocked')
  assert.equal(result.timings.approvalMs, 0)
  assert.equal(result.timings.executionMs, 0)
  assert.equal(calls, 0)
})
