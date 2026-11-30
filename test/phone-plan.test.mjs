// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

const { validatePlan, PLAN_ALLOWED_FIELDS, MAX_STEPS_DEFAULT } = await import('../lib/phone-plan-schema.js')

const riskMirror = {
  tap: 'HIGH', input_text: 'HIGH', swipe: 'HIGH', make_call: 'HIGH', send_sms: 'HIGH',
  set_brightness: 'HIGH', set_volume: 'HIGH',
  launch_app: 'LOW', back: 'LOW', home: 'LOW', recents: 'LOW', wait_ui: 'LOW',
  get_ui_tree: 'LOW', screenshot: 'LOW', get_state: 'LOW',
}

function validPlan() {
  return {
    intent: '打开设置并读 UI',
    steps: [
      { cap: 'launch_app', args: { package: 'com.android.settings' } },
      { cap: 'get_ui_tree', args: { maxDepth: 4 } },
    ],
    on_failure: 'stop_and_report',
    max_steps: 10,
  }
}

test('P1 valid plan passes and returns normalized steps', () => {
  const r = validatePlan(validPlan(), { riskByCap: riskMirror })
  assert.equal(r.ok, true)
  assert.equal(r.plan.steps.length, 2)
  assert.equal(r.plan.on_failure, 'stop_and_report')
})

test('P2 unknown top-level field rejected', () => {
  const p = validPlan(); p.loop = { while: true }
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /unknown|未知字段|field/i)
})

test('P3 over max_steps rejected', () => {
  const p = validPlan(); p.steps = new Array(200).fill({ cap: 'get_state', args: {} })
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /steps|步数|上限/i)
})

test('P4 unknown cap rejected', () => {
  const p = validPlan(); p.steps = [{ cap: 'run_code', args: {} }]
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /cap|能力|未注册/i)
})

test('P5 script cannot spoof riskLevel field', () => {
  const p = validPlan(); p.steps[0].riskLevel = 'LOW'
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /riskLevel|风险分级/i)
})

test('P6 forbidden control-flow keys rejected', () => {
  const p = validPlan(); p.steps[0].args.if = 'x'
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /control|条件|循环|field|字段/i)
})

test('P7 on_failure must be from whitelist', () => {
  const p = validPlan(); p.on_failure = 'ignore'
  const r = validatePlan(p, { riskByCap: riskMirror })
  assert.equal(r.ok, false)
  assert.match(r.error, /on_failure/i)
})

test('P8 risk grouping merges consecutive LOW, isolates HIGH', () => {
  const p = {
    steps: [
      { cap: 'get_ui_tree', args: {} },
      { cap: 'get_state', args: {} },
      { cap: 'tap', args: { x: 1, y: 2 } },
      { cap: 'back', args: {} },
    ],
  }
  const r = validatePlan(p, { riskByCap: riskMirror, groupRisks: true })
  assert.equal(r.ok, true)
  assert.deepEqual(r.groups.map((g) => g.risk), ['LOW', 'HIGH', 'LOW'])
  assert.deepEqual(r.groups.map((g) => g.caps), [['get_ui_tree', 'get_state'], ['tap'], ['back']])
})

test('P9 exports allowed fields and default step cap', () => {
  assert.ok(Array.isArray(PLAN_ALLOWED_FIELDS))
  assert.ok(PLAN_ALLOWED_FIELDS.includes('steps'))
  assert.ok(MAX_STEPS_DEFAULT > 0)
})
