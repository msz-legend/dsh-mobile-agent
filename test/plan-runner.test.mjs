// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

const { createPlanRunner } = await import('../lib/plan-runner.js')
const { validatePlan } = await import('../lib/phone-plan-schema.js')

const riskByCap = {
  tap: 'HIGH', input_text: 'HIGH', swipe: 'HIGH', make_call: 'HIGH', send_sms: 'HIGH',
  set_brightness: 'HIGH', set_volume: 'HIGH',
  launch_app: 'LOW', back: 'LOW', home: 'LOW', recents: 'LOW', wait_ui: 'LOW',
  get_ui_tree: 'LOW', screenshot: 'LOW', observe: 'LOW', get_state: 'LOW',
}

function harness({ decision = 'allowed-once', execResult = { status: 'ok', data: {} }, failExec = false } = {}) {
  const approvals = []
  const executions = []
  const bridge = {
    // Real contract: requestDeviceApproval resolves to a plain outcome STRING
    // (see approval-bridge.js runApproval / index.js `outcome !== 'allowed-once'`),
    // NOT an {ok, outcome} object. Keep the mock faithful to catch drift.
    requestDeviceApproval: async (req) => {
      approvals.push(req)
      return decision
    },
  }
  const controlPlane = {
    // Real contract: execute(deviceId, instruction) — TWO positional args
    // (see control-plane.js). A mock taking a single object hid this drift.
    execute: async (deviceId, inst) => {
      executions.push(inst)
      assert.equal(typeof deviceId, 'string')
      if (failExec) return { status: 'error', error: { code: 'node_not_found', message: 'no node' } }
      return execResult
    },
  }
  return { approvals, executions, bridge, controlPlane }
}

function run(plan, h, extra = {}) {
  const runner = createPlanRunner({ bridge: h.bridge, controlPlane: h.controlPlane, riskByCap, log: () => {}, ...extra })
  return runner.run({ plan, callId: 'call-1', deviceId: 'dev-a' })
}

test('C2 capabilities are rejected before any group approval or execution', async () => {
  for (const cap of ['screenshot', 'observe']) {
    const h = harness()
    const result = await run({ steps: [{ cap: 'tap' }, { cap }] }, h)
    assert.equal(result.error.code, 'c2-cap-blocked')
    assert.equal(h.approvals.length, 0)
    assert.equal(h.executions.length, 0)
  }
})

test('R1 LOW batch merged into one approval + one execute', async () => {
  const v = validatePlan({ steps: [
    { cap: 'get_ui_tree', args: {} }, { cap: 'get_state', args: {} },
  ] }, { riskByCap })
  const h = harness()
  const result = await run(v.plan, h)
  assert.equal(result.status, 'ok')
  assert.equal(h.approvals.length, 1)
  assert.equal(h.executions.length, 1)
  assert.equal(h.executions[0].action, 'run_plan')
  assert.equal(h.executions[0].payload.steps.length, 2)
  assert.equal(h.approvals[0].risk, 'LOW')
})

test('R2 HIGH step isolated: LOW batch submitted first, HIGH separate', async () => {
  const v = validatePlan({ steps: [
    { cap: 'get_ui_tree', args: {} }, { cap: 'tap', args: { x: 1, y: 2 } }, { cap: 'back', args: {} },
  ] }, { riskByCap })
  const h = harness()
  const result = await run(v.plan, h)
  assert.equal(result.status, 'ok')
  assert.equal(h.approvals.length, 3)
  assert.deepEqual(h.approvals.map((a) => a.risk), ['LOW', 'HIGH', 'LOW'])
  assert.deepEqual(h.executions.map((e) => e.payload.steps[0].cap), ['get_ui_tree', 'tap', 'back'])
})

test('R3 rejected approval stops before execute (fail-closed)', async () => {
  const v = validatePlan({ steps: [{ cap: 'get_ui_tree', args: {} }] }, { riskByCap })
  const h = harness({ decision: 'rejected' })
  const result = await run(v.plan, h)
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'approval-rejected')
  assert.equal(h.executions.length, 0)
})

test('R4 always decision never accepted', async () => {
  const v = validatePlan({ steps: [{ cap: 'get_ui_tree', args: {} }] }, { riskByCap })
  const h = harness()
  h.bridge.requestDeviceApproval = async (req) => { h.approvals.push(req); return 'unavailable' }
  const result = await run(v.plan, h)
  assert.equal(result.status, 'error')
  assert.match(result.error.code, /approval/)
  assert.equal(h.executions.length, 0)
})

test('R5 on_failure stop_and_report halts remaining groups', async () => {
  const v = validatePlan({ steps: [
    { cap: 'get_ui_tree', args: {} }, { cap: 'tap', args: { x: 1, y: 2 } }, { cap: 'back', args: {} },
  ], on_failure: 'stop_and_report' }, { riskByCap })
  const h = harness({ failExec: true })
  const result = await run(v.plan, h)
  assert.equal(result.status, 'error')
  assert.equal(h.executions.length, 1)
  assert.equal(h.approvals.length, 1)
})

test('R6 on_failure continue proceeds past failure', async () => {
  const v = validatePlan({ steps: [
    { cap: 'get_ui_tree', args: {} }, { cap: 'tap', args: { x: 1, y: 2 } }, { cap: 'back', args: {} },
  ], on_failure: 'continue' }, { riskByCap })
  const h = harness({ failExec: true })
  const result = await run(v.plan, h)
  assert.equal(h.executions.length, 3)
  assert.equal(result.status, 'error')
  assert.ok(Array.isArray(result.results) && result.results.length === 3)
})

test('continued plan reports embedded step failure', async () => {
  const h = harness({ execResult: { status: 'ok', data: { results: [{ status: 'error', code: 'failed', message: 'failed step' }] } } })
  const result = await run({ steps: [{ cap: 'get_state' }], on_failure: 'continue' }, h)
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'failed')
})

test('timeout and cancelled execution results are reported as errors', async () => {
  for (const status of ['timeout', 'cancelled']) {
    const h = harness({ execResult: { status } })
    const result = await run({ steps: [{ cap: 'get_state' }] }, h)
    assert.equal(result.status, 'error')
    assert.equal(result.results[0].status, 'error')
  }
})

test('R7 invalid plan rejected before any approval', async () => {
  const h = harness()
  const runner = createPlanRunner({ bridge: h.bridge, controlPlane: h.controlPlane, riskByCap, log: () => {} })
  const result = await runner.run({ plan: { steps: [{ cap: 'run_code', args: {} }] }, callId: 'c', deviceId: 'd' })
  assert.equal(result.status, 'error')
  assert.equal(h.approvals.length, 0)
})

test('R8 repeat 展开的计划可越过默认 32 步、受硬上限 64 约束', async () => {
  const h = harness()
  const steps = Array.from({ length: 40 }, () => ({ cap: 'get_ui_tree', args: {} }))
  const result = await run({ steps }, h)
  assert.equal(result.status, 'ok', JSON.stringify(result.error ?? {}))
  assert.equal(h.approvals.length, 1)
  assert.equal(h.executions[0].payload.steps.length, 40)

  const h2 = harness()
  const overHard = await run({ steps: Array.from({ length: 65 }, () => ({ cap: 'get_ui_tree', args: {} })) }, h2)
  assert.equal(overHard.status, 'error')
  assert.equal(overHard.error.code, 'invalid_plan')
  assert.equal(h2.approvals.length, 0)
})

test('R7 approval request carries ruleId', async () => {
  const v = validatePlan({ steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] }, { riskByCap })
  const h = harness()
  const runner = createPlanRunner({ bridge: h.bridge, controlPlane: h.controlPlane, riskByCap, log: () => {} })
  await runner.run({ plan: v.plan, callId: 'call-1', deviceId: 'dev-a', ruleId: 'rule-7' })
  assert.equal(h.approvals[0].ruleId, 'rule-7')
})

test('R8 已中止的信号不再发起审批或动作', async () => {
  const v = validatePlan({ steps: [{ cap: 'get_ui_tree', args: {} }] }, { riskByCap })
  const h = harness()
  const runner = createPlanRunner({ bridge: h.bridge, controlPlane: h.controlPlane, riskByCap, log: () => {} })
  const controller = new AbortController()
  controller.abort()
  const result = await runner.run({ plan: v.plan, callId: 'call-1', deviceId: 'dev-a', signal: controller.signal })
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'aborted')
  assert.equal(h.approvals.length, 0)
  assert.equal(h.executions.length, 0)
})
