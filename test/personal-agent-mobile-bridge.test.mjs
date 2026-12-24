// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { buildMobileState, createMobilePersonalAgentBridge, executeMobileAction, mobileActionDigest } from '../lib/personal-agent/mobile-bridge.js'
import { createControlPlane } from '../lib/control-plane.js'

const makePersonalAgent = () => ({
  health: () => ({ ok: true, killSwitch: false, pendingApprovals: 1, inboxUnread: 2, deadLetters: 1 }),
  listApprovals: () => [{ id: 'apr-1', action: 'tap', status: 'pending', requestedAt: 100, extraSecret: 'must-not-leak' }],
  listRuns: () => [{ id: 'run-1', status: 'succeeded', ruleId: 'rule-1', model: 'm', startedAt: 10, finishedAt: 20, latencyMs: 10, inputTokens: 3, outputTokens: 4, outputSummary: '秘密正文' }],
  listRunSteps: () => [
    { seq: 0, kind: 'context', detail: { eventId: 'e-1', device: { state: 'on' } }, at: 11 },
    { seq: 1, kind: 'tool_call', detail: { tool: 'tap', step: 1, argsDigest: 'abcd', secret: '不能下发' }, at: 12 },
  ],
  listInbox: () => [{ id: 'in-1', kind: 'result', title: '任务完成', priority: 1, status: 'unread', createdAt: 30, body: '不能下发' }],
  listJobs: () => [{ id: 'job-1', jobType: 'agent', errorCode: 'llm-timeout', attempts: 3, createdAt: 40, payload: { prompt: '不能下发' } }],
  cancelRun: (id) => ({ ok: id === 'run-1', error: id === 'run-1' ? undefined : 'run-not-found' }),
  markInboxRead: (id) => id === 'in-1',
  dismissInboxItem: (id) => id === 'in-1',
  replayJob: (id) => id === 'job-1',
  setKillSwitch: (enabled) => ({ ok: true, enabled }),
})

const makeApprovals = () => {
  const calls = []
  return {
    calls,
    pending: () => [{ requestId: 'apr-1', risk: 'high', ruleId: 'rule-1', trigger: 'webhook', expiresAt: 5000, automation: true, noAlways: false }],
    decide: (input) => {
      calls.push(input)
      return { ok: true, outcome: input.decision === 'once' ? 'allowed-once' : 'rejected' }
    },
  }
}

test('MB1: 状态快照只含脱敏摘要字段，不下发正文与原始载荷', () => {
  const state = buildMobileState({ personalAgent: makePersonalAgent(), approvals: makeApprovals(), now: () => 999 })
  assert.equal(state.type, 'personal_agent_state')
  assert.equal(state.generatedAt, 999)
  assert.equal(state.health.ok, true)
  assert.equal(state.health.pendingApprovals, 1)
  assert.equal(state.health.inboxUnread, 2)
  assert.equal(state.approvals.length, 1)
  assert.equal(state.approvals[0].id, 'apr-1')
  assert.equal(state.approvals[0].risk, 'high')
  assert.equal(state.approvals[0].ruleId, 'rule-1')
  assert.equal(state.approvals[0].triggerSource, 'webhook')
  assert.equal(state.approvals[0].expiresAt, 5000)
  assert.equal(state.approvals[0].automation, true)
  assert.equal(state.runs[0].id, 'run-1')
  assert.equal(state.runs[0].steps.length, 2)
  assert.equal(state.runs[0].steps[1].tool, 'tap')
  assert.equal(state.runs[0].steps[1].argsDigest, 'abcd')
  assert.equal(state.inbox[0].title, '任务完成')
  assert.equal(state.deadLetters[0].errorCode, 'llm-timeout')
  const json = JSON.stringify(state)
  for (const secret of ['must-not-leak', '秘密正文', '不能下发', 'prompt']) {
    assert.equal(json.includes(secret), false, secret)
  }
})

test('MB2: state_request 回一帧带 requestId 的脱敏状态', async () => {
  const sent = []
  const bridge = createMobilePersonalAgentBridge({
    personalAgent: makePersonalAgent(),
    approvals: makeApprovals(),
    send: (deviceId, frame) => sent.push({ deviceId, frame }),
    onlineDeviceIds: () => ['dev-1'],
    now: () => 1,
  })
  const result = await bridge.handleFrame('dev-1', { type: 'personal_agent_state_request', requestId: 'req-1' })
  assert.equal(result.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].deviceId, 'dev-1')
  assert.equal(sent[0].frame.ackRequestId, 'req-1')
  assert.equal(sent[0].frame.ok, true)
})

test('MB3: approval_decide 绑定已认证 deviceId，always 透传给审批桥判定', async () => {
  const approvals = makeApprovals()
  const sent = []
  const bridge = createMobilePersonalAgentBridge({
    personalAgent: makePersonalAgent(),
    approvals,
    send: (deviceId, frame) => sent.push({ deviceId, frame }),
    onlineDeviceIds: () => ['dev-1', 'dev-2'],
    now: () => 1,
  })
  const once = await bridge.handleFrame('dev-1', {
    type: 'personal_agent_act', requestId: 'r-1', op: 'approval_decide', targetId: 'apr-1', extra: { decision: 'once' },
  })
  assert.equal(once.ok, true)
  assert.equal(approvals.calls[0].requestId, 'apr-1')
  assert.equal(approvals.calls[0].decision, 'once')
  assert.equal(approvals.calls[0].deviceId, 'dev-1')
  // 回执发给当事设备，并向全部在线设备广播状态帧。
  assert.equal(sent[0].frame.ackRequestId, 'r-1')
  assert.equal(sent.length, 3)

  const always = await bridge.handleFrame('dev-1', {
    type: 'personal_agent_act', op: 'approval_decide', targetId: 'apr-1', extra: { decision: 'always' },
  })
  assert.equal(always.ok, true)
  assert.equal(approvals.calls.length, 2)
  assert.equal(approvals.calls[1].decision, 'always')
  assert.equal(approvals.calls[1].deviceId, 'dev-1')
})

test('MB4: 受控动作分发与参数校验', () => {
  const personalAgent = makePersonalAgent()
  const calls = []
  personalAgent.cancelRun = (id) => { calls.push(['cancelRun', id]); return { ok: true } }
  personalAgent.markInboxRead = (id) => { calls.push(['markInboxRead', id]); return true }
  personalAgent.dismissInboxItem = (id) => { calls.push(['dismissInboxItem', id]); return true }
  personalAgent.replayJob = (id) => { calls.push(['replayJob', id]); return true }
  personalAgent.setKillSwitch = (enabled) => { calls.push(['setKillSwitch', enabled]); return { ok: true, enabled } }

  assert.equal(executeMobileAction({ personalAgent, op: 'run_cancel', targetId: 'run-1' }).ok, true)
  assert.equal(executeMobileAction({ personalAgent, op: 'inbox_read', targetId: 'in-1' }).ok, true)
  assert.equal(executeMobileAction({ personalAgent, op: 'inbox_dismiss', targetId: 'in-1' }).ok, true)
  assert.equal(executeMobileAction({ personalAgent, op: 'job_replay', targetId: 'job-1' }).ok, true)
  assert.equal(executeMobileAction({ personalAgent, op: 'kill_switch', extra: { enabled: true } }).ok, true)
  assert.deepEqual(calls, [
    ['cancelRun', 'run-1'], ['markInboxRead', 'in-1'], ['dismissInboxItem', 'in-1'],
    ['replayJob', 'job-1'], ['setKillSwitch', true],
  ])
  assert.equal(executeMobileAction({ personalAgent, op: 'kill_switch', extra: { enabled: 'yes' } }).error, 'enabled-must-be-boolean')
  assert.equal(executeMobileAction({ personalAgent, op: 'run_cancel', targetId: '' }).error, 'invalid-target')
  assert.equal(executeMobileAction({ personalAgent, op: 'unknown-op', targetId: 'x' }).error, 'unknown-op')
})

test('MB5: control-plane 只把已认证连接的 deviceId 交给数据面桥接', async () => {
  const seen = []
  const plane = createControlPlane({ config: {}, log: () => {}, pairing: {}, hub: {} })
  plane.setMobilePersonalAgent({ handleFrame: (deviceId, msg) => { seen.push({ deviceId, type: msg.type }) } })
  const ws = new EventEmitter()
  ws.readyState = 1
  ws.send = () => {}
  ws.close = () => {}
  plane.register('auth-device', ws)
  ws.emit('message', JSON.stringify({ type: 'personal_agent_state_request', deviceId: 'spoofed' }))
  ws.emit('message', JSON.stringify({ type: 'personal_agent_act', op: 'kill_switch', extra: { enabled: true } }))
  ws.emit('message', JSON.stringify({ type: 'pong' }))
  assert.deepEqual(seen, [
    { deviceId: 'auth-device', type: 'personal_agent_state_request' },
    { deviceId: 'auth-device', type: 'personal_agent_act' },
  ])
  assert.equal(plane.onlineDeviceIds().length, 1)
  assert.equal(plane.sendFrame('auth-device', { type: 'personal_agent_state', ok: true }), true)
})

test('MB6: 手机动作指纹摘要稳定且键序无关', () => {
  assert.equal(mobileActionDigest('tap', { x: 1, y: 2 }), mobileActionDigest('tap', { y: 2, x: 1 }))
  assert.notEqual(mobileActionDigest('tap', { x: 1, y: 2 }), mobileActionDigest('tap', { x: 1, y: 3 }))
})
