// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseLearningDecision, redactTrace, traceDigest, validateLearnedSkill } from '../lib/skill-learning-schema.js'
test('SLS1: free text and numbers are redacted, action shape is preserved', () => {
  const trace = {
    entries: [
      {
        tool: 'phone_control',
        action: 'input_text',
        status: 'ok',
        payload: { selector: { by: 'text', value: '搜索' }, text: '我的银行卡密码', x: 10, y: 20 },
      },
      {
        tool: 'phone_tap',
        action: 'tap',
        status: 'ok',
        payload: { x: 100, y: 200 },
      },
    ],
  }
  const redacted = redactTrace(trace)
  assert.equal(redacted.entries[0].action, 'input_text')
  assert.equal(redacted.entries[0].status, 'ok')
  assert.equal(redacted.entries[0].payload.text, '[REDACTED]')
  assert.equal(redacted.entries[0].payload.selector.by, 'text')
  assert.equal(redacted.entries[0].payload.selector.value, '[REDACTED]')
  assert.equal(redacted.entries[0].payload.x, 10)
  assert.equal(redacted.entries[1].payload.x, 100)
  assert.equal(JSON.stringify(redacted).includes('银行卡'), false)
})

test('SLS2: credential-looking keys are dropped from payloads', () => {
  const redacted = redactTrace({
    entries: [
      {
        tool: 'phone_control',
        action: 'tap',
        status: 'ok',
        payload: { token: 'abc', password: 'p', cookie: 'c', selector: { by: 'resourceId', value: 'fab' } },
      },
    ],
  })
  const payload = redacted.entries[0].payload
  assert.equal('token' in payload, false)
  assert.equal('password' in payload, false)
  assert.equal('cookie' in payload, false)
  assert.equal(payload.selector.value, 'fab')
})

test('SLS3: plan steps keep caps and redact step text, entry count is capped', () => {
  const steps = Array.from({ length: 80 }, (_, index) => ({ cap: 'tap', args: { x: index, y: index } }))
  steps[0] = { cap: 'input_text', args: { text: '机密内容' } }
  const redacted = redactTrace({
    entries: [
      {
        tool: 'phone_flow',
        action: 'run_plan',
        status: 'ok',
        plan: { intent: '发消息', on_failure: 'stop_and_report', steps },
      },
    ],
  })
  const entry = redacted.entries[0]
  assert.equal(entry.plan.steps.length, 64)
  assert.equal(entry.plan.steps[0].cap, 'input_text')
  assert.equal(entry.plan.steps[0].args.text, '[REDACTED]')
  assert.equal(entry.plan.steps[1].args.x, 1)
  assert.equal(JSON.stringify(redacted).includes('机密内容'), false)
})

test('SLS4: trace digest is stable across key order and differs on content', () => {
  const a = redactTrace({ entries: [{ tool: 'phone_tap', action: 'tap', status: 'ok', payload: { x: 1, y: 2 } }] })
  const b = redactTrace({ entries: [{ tool: 'phone_tap', action: 'tap', status: 'ok', payload: { y: 2, x: 1 } }] })
  const c = redactTrace({ entries: [{ tool: 'phone_tap', action: 'tap', status: 'ok', payload: { x: 3, y: 2 } }] })
  assert.equal(traceDigest(a), traceDigest(b))
  assert.notEqual(traceDigest(a), traceDigest(c))
  assert.match(traceDigest(a), /^[0-9a-f]{64}$/)
})
