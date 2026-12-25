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

// ——— 手机端建规则：规则快照与 rule_save / rule_toggle / rule_delete ———

const makeRuleAgent = () => {
  const rules = []
  return {
    rules,
    health: () => ({ ok: true, killSwitch: false, pendingApprovals: 0, inboxUnread: 0, deadLetters: 0 }),
    listApprovals: () => [],
    listRuns: () => [],
    listInbox: () => [],
    listJobs: () => [],
    listRules: async () => rules.map((rule) => ({ ...rule })),
    listRulesSync: () => rules.map((rule) => ({ ...rule })),
    upsertRule: async (rule) => {
      if (typeof rule?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(rule.id)) return { ok: false, error: 'invalid-rule-id' }
      const index = rules.findIndex((item) => item.id === rule.id)
      if (index >= 0) rules[index] = rule
      else rules.push(rule)
      return { ok: true, rule }
    },
    setRuleEnabled: async (ruleId, enabled) => {
      const rule = rules.find((item) => item.id === ruleId)
      if (rule === undefined) return { ok: false, error: 'rule-not-found' }
      rule.enabled = enabled === true
      return { ok: true, rule }
    },
    removeRule: async (ruleId) => {
      const before = rules.length
      for (let i = rules.length - 1; i >= 0; i -= 1) if (rules[i].id === ruleId) rules.splice(i, 1)
      return before - rules.length
    },
  }
}

const newRule = () => ({
  name: '微信提醒',
  trigger: { event: 'notification_posted', packageName: 'com.tencent.mm' },
  conditions: { hasContent: true },
  action: { type: 'notify', title: '$event.title', body: '$event.text' },
  mode: 'execute',
})

test('MB7: 状态快照带规则列表（完整对象供编辑，name 缺省回退 id，非法 id 丢弃，有上限）', () => {
  const agent = makeRuleAgent()
  agent.rules.push({ id: 'r1', name: '微信提醒', enabled: true, mode: 'execute' })
  agent.rules.push({ id: 'r2', mode: 'shadow' })
  agent.rules.push({ id: '', name: '坏规则' })
  for (let i = 0; i < 40; i += 1) agent.rules.push({ id: `bulk-${i}` })
  const state = buildMobileState({ personalAgent: agent, approvals: makeApprovals(), now: () => 1 })
  assert.equal(state.rules.length, 30)
  assert.equal(state.rules[0].name, '微信提醒')
  assert.equal(state.rules[0].mode, 'execute')
  assert.equal(state.rules[1].name, 'r2')
  assert.equal(state.rules.some((rule) => rule.id === 'r2'), true)
})

test('MB8: rule_save / rule_toggle / rule_delete 动作分发与校验', async () => {
  const agent = makeRuleAgent()
  const saved = await executeMobileAction({
    personalAgent: agent, approvals: makeApprovals(), op: 'rule_save', extra: { rule: newRule() },
  })
  assert.equal(saved.ok, true)
  assert.match(saved.ruleId, /^phone-[a-z0-9]+-[a-f0-9]{6}$/)
  assert.equal(agent.rules.length, 1)
  assert.equal(agent.rules[0].id, saved.ruleId)

  // 带 id 为编辑覆盖：保留 id 更新内容。
  const edited = await executeMobileAction({
    personalAgent: agent,
    approvals: makeApprovals(),
    op: 'rule_save',
    extra: { rule: { ...newRule(), id: saved.ruleId, name: '改过的名字' } },
  })
  assert.equal(edited.ok, true)
  assert.equal(edited.ruleId, saved.ruleId)
  assert.equal(agent.rules.length, 1)
  assert.equal(agent.rules[0].name, '改过的名字')

  // 校验失败透传 store 的错误码。
  agent.upsertRule = async () => ({ ok: false, error: 'invalid-agent-prompt' })
  const rejected = await executeMobileAction({
    personalAgent: agent, approvals: makeApprovals(), op: 'rule_save', extra: { rule: newRule() },
  })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error, 'invalid-agent-prompt')
  const bad = await executeMobileAction({
    personalAgent: agent, approvals: makeApprovals(), op: 'rule_save', extra: { rule: 'not-an-object' },
  })
  assert.equal(bad.error, 'invalid-rule')

  const agent2 = makeRuleAgent()
  agent2.rules.push({ id: 'r1', enabled: true })
  const toggled = await executeMobileAction({
    personalAgent: agent2, approvals: makeApprovals(), op: 'rule_toggle', targetId: 'r1', extra: { enabled: false },
  })
  assert.equal(toggled.ok, true)
  assert.equal(agent2.rules[0].enabled, false)
  const badToggle = await executeMobileAction({
    personalAgent: agent2, approvals: makeApprovals(), op: 'rule_toggle', targetId: 'r1', extra: { enabled: 'no' },
  })
  assert.equal(badToggle.error, 'enabled-must-be-boolean')
  const missing = await executeMobileAction({
    personalAgent: agent2, approvals: makeApprovals(), op: 'rule_toggle', targetId: 'nope', extra: { enabled: true },
  })
  assert.equal(missing.error, 'rule-not-found')

  const removed = await executeMobileAction({
    personalAgent: agent2, approvals: makeApprovals(), op: 'rule_delete', targetId: 'r1',
  })
  assert.equal(removed.ok, true)
  assert.equal(agent2.rules.length, 0)
  const removedAgain = await executeMobileAction({
    personalAgent: agent2, approvals: makeApprovals(), op: 'rule_delete', targetId: 'r1',
  })
  assert.equal(removedAgain.error, 'rule-not-found')

  // 未装配规则管理能力时拒绝，而不是静默成功。
  const unavailable = await executeMobileAction({
    personalAgent: {}, approvals: makeApprovals(), op: 'rule_save', extra: { rule: newRule() },
  })
  assert.equal(unavailable.error, 'rule-admin-unavailable')
})

test('MB9: handleFrame 等规则保存落盘后再回执，并广播带最新规则的状态', async () => {
  const agent = makeRuleAgent()
  const sent = []
  const bridge = createMobilePersonalAgentBridge({
    personalAgent: agent,
    approvals: makeApprovals(),
    send: (deviceId, frame) => sent.push({ deviceId, frame }),
    onlineDeviceIds: () => ['dev-1', 'dev-2'],
    now: () => 1,
  })
  const saved = await bridge.handleFrame('dev-1', {
    type: 'personal_agent_act', requestId: 'req-save', op: 'rule_save', extra: { rule: newRule() },
  })
  assert.equal(saved.ok, true)
  assert.match(saved.ruleId, /^phone-/)
  // 回执帧（发当事设备）带 ackRequestId、ok 与最新规则；另有广播帧。
  assert.equal(sent[0].deviceId, 'dev-1')
  assert.equal(sent[0].frame.ackRequestId, 'req-save')
  assert.equal(sent[0].frame.ok, true)
  assert.equal(sent[0].frame.rules.length, 1)
  assert.equal(sent[0].frame.rules[0].name, '微信提醒')
  assert.ok(sent.length >= 3)
  assert.ok(sent.some(({ deviceId, frame }) => deviceId === 'dev-2' && frame.ackRequestId === undefined && frame.rules?.length === 1))

  const toggled = await bridge.handleFrame('dev-1', {
    type: 'personal_agent_act', requestId: 'req-toggle', op: 'rule_toggle', targetId: saved.ruleId, extra: { enabled: false },
  })
  assert.equal(toggled.ok, true)
  const lastAck = sent.filter(({ frame }) => frame.ackRequestId === 'req-toggle')[0].frame
  assert.equal(lastAck.ok, true)
  assert.equal(lastAck.rules[0].enabled, false)
})
