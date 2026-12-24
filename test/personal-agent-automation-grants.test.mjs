// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createAlways } from '../lib/always.js'
import { createApprovalBridge } from '../lib/approval-bridge.js'
import { createStore } from '../lib/store.js'
import { createPlanRunner } from '../lib/plan-runner.js'
import { createActionExecutor } from '../lib/personal-agent/action-executor.js'
import { automationAlwaysTarget, createAutomationGrants, isAutomationAlwaysAllowed } from '../lib/personal-agent/automation-grants.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createPersonalAgent } from '../lib/personal-agent.js'

const makeStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-grants-'))
  const store = createEventStore({ filePath: path.join(dir, 'pa.sqlite') })
  return { dir, store }
}

const makeApprovalHarness = (dir, grants) => {
  const events = []
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: () => {},
    sendTo: () => {},
    hasOnlineDevice: () => true,
    onlineDeviceIds: () => new Set(['dev-1']),
    onOffline: () => {},
    onceDeviceOnline: (hook) => { hook(); return () => {} },
  }
  const config = { approvalTimeoutMs: 5000, approvalTimeoutRemoteMs: 5000, offlineGraceMs: 0, approvalTimeoutAutoAllow: false }
  const always = createAlways({ store: createStore(dir), config, log: () => {} })
  const bridge = createApprovalBridge({
    config, hub, always,
    args: { take: () => undefined },
    origins: { originOf: () => 'local' },
    log: () => {},
    automationGrants: grants,
  })
  return { bridge, events }
}

const requestAutomationApproval = (bridge, { cap = 'tap', args = { x: 1, y: 2 }, ruleId = 'rule-1', automation = true } = {}) => {
  let outcome
  const promise = bridge.requestDeviceApproval({
    toolName: 'phone_control',
    callId: 'call-1',
    args: { action: 'run_plan', risk: 'LOW', caps: [cap], steps: [{ cap, args }] },
    sentence: '执行操作组',
    detail: '1. tap',
    risk: 'LOW',
    sessionId: '',
    automation,
    ruleId,
    fingerprint: 'fp-1',
  }).then((value) => { outcome = value })
  const request = bridge.pending()[0]
  return { promise, request, getOutcome: () => outcome }
}

test('AG1: 白名单动作可记忆，input_text/C3/未知动作与非自动化审批拒绝', () => {
  assert.equal(isAutomationAlwaysAllowed('tap'), true)
  assert.equal(isAutomationAlwaysAllowed('launch_app'), true)
  assert.equal(isAutomationAlwaysAllowed('mcp:server:tool'), true)
  assert.equal(isAutomationAlwaysAllowed('input_text'), false)
  assert.equal(isAutomationAlwaysAllowed('make_call'), false)
  assert.equal(isAutomationAlwaysAllowed('send_sms'), false)
  assert.equal(isAutomationAlwaysAllowed('unknown_tool'), false)
  const entry = {
    automation: true,
    ruleId: 'rule-1',
    args: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
  }
  const target = automationAlwaysTarget(entry)
  assert.equal(target.ok, true)
  assert.equal(target.ruleId, 'rule-1')
  assert.equal(target.action, 'tap')
  assert.equal(automationAlwaysTarget({ ...entry, automation: false }).error, 'always-not-allowed-for-automation')
  assert.equal(automationAlwaysTarget({ ...entry, ruleId: null }).error, 'always-fingerprint-unavailable')
  assert.equal(automationAlwaysTarget({ ...entry, args: { steps: [{ cap: 'input_text', args: { text: 'hi' } }] } }).error, 'always-not-allowed-for-automation')
})

test('AG2: approval-bridge 自动化 always 只写有界规则表，交互式 phone_control 仍恒拒', async () => {
  const { store, dir } = makeStore()
  try {
    const grants = createAutomationGrants({ eventStore: store })
    const { bridge } = makeApprovalHarness(dir, grants)
    const auto = requestAutomationApproval(bridge)
    const decided = bridge.decide({ requestId: auto.request.requestId, decision: 'always', deviceId: 'dev-1' })
    assert.equal(decided.ok, true)
    assert.equal(decided.outcome === undefined ? decided.rule.scope : undefined, undefined)
    assert.equal(decided.rule.scope, 'automation')
    assert.equal(decided.rule.action, 'tap')
    await auto.promise
    assert.equal(store.listAutomationGrants().length, 1)
    assert.equal(store.listAudit()[0].action, 'always-rule-add')
    assert.equal(store.listAudit()[0].actor, 'device')
    assert.equal(store.verifyAudit().ok, true)

    // 同一张审批卡不能重复结算；交互式审批卡仍不能 always。
    assert.equal(bridge.decide({ requestId: auto.request.requestId, decision: 'always', deviceId: 'dev-1' }).error, 'already-settled')
    const interactive = requestAutomationApproval(bridge, { automation: false, ruleId: null })
    assert.equal(bridge.decide({ requestId: interactive.request.requestId, decision: 'always', deviceId: 'dev-1' }).error, 'always-not-allowed-for-phone-control')
    bridge.decide({ requestId: interactive.request.requestId, decision: 'reject', deviceId: 'dev-1' })
    await interactive.promise
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AG3: input_text 自动化审批拒绝记忆 always，且不悄悄降级为 once', async () => {
  const { store, dir } = makeStore()
  try {
    const grants = createAutomationGrants({ eventStore: store })
    const { bridge } = makeApprovalHarness(dir, grants)
    const auto = requestAutomationApproval(bridge, { cap: 'input_text', args: { text: 'hello' } })
    const result = bridge.decide({ requestId: auto.request.requestId, decision: 'always', deviceId: 'dev-1' })
    assert.equal(result.ok, false)
    assert.equal(result.error, 'always-not-allowed-for-automation')
    assert.equal(store.listAutomationGrants().length, 0)
    bridge.decide({ requestId: auto.request.requestId, decision: 'reject', deviceId: 'dev-1' })
    await auto.promise
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AG4: 命中规则跳过弹卡，撤销后重新弹卡，拒绝决策与审计链留痕', async () => {
  const { store, dir } = makeStore()
  try {
    const grants = createAutomationGrants({ eventStore: store })
    const executeCalls = []
    store.startRun({ runId: 'run-1', ruleId: 'rule-1' })
    const executor = createActionExecutor({
      eventStore: store,
      automationGrants: grants,
      now: () => 1_000_000,
      executeAction: async (request) => {
        executeCalls.push(request)
        // 模拟 planRunner 审批门：未命中 always 规则则拒绝执行。
        if (request.autoApproved !== true) {
          throw Object.assign(new Error('approval-rejected'), { code: 'approval-rejected' })
        }
        return { ok: true, status: 'ok' }
      },
    })
    const invocation = {
      action: 'tap',
      args: { x: 1, y: 2 },
      provenance: 'rule',
      runId: 'run-1',
      stepId: 0,
      grant: { grantId: 'grant-1', ruleId: 'rule-1', allowedActions: ['tap'] },
    }
    // 首次执行需要审批；autoApproved=false。
    const first = executor.execute(invocation)
    assert.equal(executor.pendingApprovals().length, 1)
    const target = automationAlwaysTarget({
      automation: true,
      ruleId: 'rule-1',
      args: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
    })
    assert.equal(grants.add(target).ok, true)
    await assert.rejects(first, /approval-rejected/)
    assert.equal(executeCalls[0].autoApproved, false)

    // 第二次同规则同指纹命中规则，跳过审批。
    const second = await executor.execute({ ...invocation, stepId: 1 })
    assert.equal(second.ok, true)
    assert.equal(executeCalls[1].autoApproved, true)
    assert.equal(store.listApprovals({ status: 'pending' }).length, 0)
    assert.equal(store.listAudit().some((entry) => entry.decision === 'auto-approved'), true)

    // 撤销后重新弹卡。
    const [grant] = store.listAutomationGrants()
    assert.equal(grants.revoke(grant.id), true)
    const third = executor.execute({ ...invocation, stepId: 2 })
    try {
      assert.equal(executeCalls.length, 3)
      assert.equal(executeCalls[2].autoApproved, false)
      assert.equal(store.listApprovals({ status: 'pending' }).length, 1)
    } finally {
      await assert.rejects(third, /approval-rejected/)
    }
    assert.equal(store.verifyAudit().ok, true)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('AG5: plan-runner autoApproved 跳过弹卡但仍执行计划校验与 C2 门', async () => {
  let approvalCalls = 0
  const executed = []
  const runner = createPlanRunner({
    bridge: { requestDeviceApproval: async () => { approvalCalls += 1; return 'allowed-once' } },
    controlPlane: { execute: async (deviceId, instruction) => { executed.push(instruction); return { status: 'ok' } } },
    riskByCap: { tap: 'LOW', screenshot: 'LOW' },
  })
  const ok = await runner.run({
    plan: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
    automation: true,
    autoApproved: true,
  })
  assert.equal(ok.status, 'ok')
  assert.equal(approvalCalls, 0)
  assert.equal(executed.length, 1)
  const blocked = await runner.run({
    plan: { steps: [{ cap: 'screenshot', args: {} }] },
    automation: true,
    autoApproved: true,
  })
  assert.equal(blocked.status, 'error')
  assert.equal(blocked.error.code, 'c2-cap-blocked')
  assert.equal(executed.length, 1)
})

test('AG6: 规则停用或删除级联撤销自动化授权', async () => {
  const { store, dir } = makeStore()
  try {
    const grants = createAutomationGrants({ eventStore: store })
    const agent = createPersonalAgent({
      eventStore: store,
      rulesFilePath: path.join(dir, 'rules.json'),
      automationGrants: grants,
    })
    const rule = {
      id: 'rule-1',
      enabled: true,
      trigger: { event: 'notification_posted' },
      conditions: {},
      action: { type: 'plan', steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] },
    }
    assert.equal((await agent.upsertRule(rule)).ok, true)
    assert.equal(grants.add(automationAlwaysTarget({ automation: true, ruleId: 'rule-1', args: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] } })).ok, true)
    assert.equal(agent.listAutomationGrants().length, 1)
    await agent.setRuleEnabled('rule-1', false)
    assert.equal(agent.listAutomationGrants().length, 0)
    assert.equal((await agent.setRuleEnabled('rule-1', true)).ok, true)
    assert.equal(grants.add(automationAlwaysTarget({ automation: true, ruleId: 'rule-1', args: { steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] } })).ok, true)
    await agent.removeRule('rule-1')
    assert.equal(agent.listAutomationGrants().length, 0)
  } finally {
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
