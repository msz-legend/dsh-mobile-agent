import assert from 'node:assert/strict'
import test from 'node:test'

import { ATOMIC_PHONE_TOOL_NAMES, ATOMIC_PHONE_TOOL_SPECS } from '../lib/atomic-phone-tools.js'
import { createFlowRunner, FLOW_BLOCKED_CAPS } from '../lib/flow-runner.js'
import { PHONE_RISK_BY_CAP } from '../lib/phone-plan-schema.js'
import { createScreenshotStore } from '../lib/screenshot-store.js'

const as = (spec, name) => spec.find((s) => s.name === name)

test('atomic tool specs expose 15 non-C3 actions', () => {
  assert.equal(ATOMIC_PHONE_TOOL_SPECS.length, 15)
  assert.equal(ATOMIC_PHONE_TOOL_NAMES.includes('phone_tap'), true)
  assert.equal(ATOMIC_PHONE_TOOL_NAMES.includes('phone_control'), false)
  assert.equal(ATOMIC_PHONE_TOOL_NAMES.some((n) => n.includes('call') || n.includes('sms')), false)
  assert.deepEqual(as(ATOMIC_PHONE_TOOL_SPECS, 'phone_tap').buildPayload({ selector: { by: 'text', value: 'OK' }, x: 1 }), {
    selector: { by: 'text', value: 'OK' },
  })
  assert.deepEqual(as(ATOMIC_PHONE_TOOL_SPECS, 'phone_tap').buildPayload({ x: 10, y: 20 }), { x: 10, y: 20 })
})

test('phone_flow blocks C3 caps before approval', async () => {
  let approvalCalls = 0
  let executeCalls = 0
  const runner = createFlowRunner({
    bridge: { requestDeviceApproval: async () => { approvalCalls += 1; return 'allowed-once' } },
    controlPlane: { execute: async () => { executeCalls += 1; return { status: 'ok' } } },
    riskByCap: PHONE_RISK_BY_CAP,
  })
  for (const cap of FLOW_BLOCKED_CAPS) {
    const out = await runner.run({
      plan: { steps: [{ cap, args: {} }] },
      deviceId: 'test-device',
    })
    assert.equal(out.status, 'error')
    assert.equal(out.error.code, 'c3-cap-blocked')
  }
  assert.equal(approvalCalls, 0)
  assert.equal(executeCalls, 0)
})

test('phone_flow approves once and sends complete plan', async () => {
  const approvals = []
  const executions = []
  const runner = createFlowRunner({
    bridge: {
      requestDeviceApproval: async (req) => {
        approvals.push(req)
        return 'allowed-once'
      },
    },
    controlPlane: {
      execute: async (deviceId, instruction) => {
        executions.push({ deviceId, instruction })
        return { status: 'ok', data: { results: [{ cap: 'back', ok: true }, { cap: 'home', ok: true }] } }
      },
    },
    riskByCap: PHONE_RISK_BY_CAP,
  })
  const out = await runner.run({
    plan: { intent: 'test', steps: [{ cap: 'back', args: {} }, { cap: 'home', args: {} }] },
    callId: 'test-flow',
    deviceId: 'test-device',
    sessionId: 's1',
  })
  assert.equal(out.status, 'ok')
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0].args.action, 'run_plan')
  assert.equal(approvals[0].args.caps.join(','), 'back,home')
  assert.equal(executions.length, 1)
  assert.equal(executions[0].instruction.action, 'run_plan')
  assert.equal(executions[0].instruction.payload.plan.steps.length, 2)
})

test('screenshot store resolves process-local screenshotRef', async () => {
  const dir = await import('node:fs/promises').then((m) => m.mkdtemp('/tmp/dsh-shot-'))
  const store = createScreenshotStore({ storeDir: dir })
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')
  const saved = await store.save({
    instructionId: 'shot-1',
    imageData: png,
    format: 'png',
  })
  assert.equal(saved.screenshotRef, saved.imageRef)
  const loaded = store.load(saved.imageRef)
  assert.ok(loaded)
  assert.ok(store.load(saved.screenshotRef))
  assert.equal(loaded.mimeType, 'image/png')
  assert.deepEqual(loaded.bytes, png)
  assert.equal(store.load('screenshot://deadbeef'), null)
  assert.equal(store.load('/etc/passwd'), null)
})
