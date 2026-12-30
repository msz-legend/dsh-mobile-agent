// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 扩展夹具执行器：审批超时 / C2 / C3 / 技能回放 / 规则版本 / 工作流分支循环。
 * 全部驱动真实模块，只替换存储路径与设备端 IO；返回值不包含原始通知正文。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { checkPageAllowed } from '../../lib/blocklist-guard.js'
import { chooseStrategy } from '../../lib/perception-router.js'
import { normalizeDeviceEvent } from '../../lib/personal-agent/event-envelope.js'
import { createPersonalAgent } from '../../lib/personal-agent.js'
import { createEventStore } from '../../lib/personal-agent/event-store.js'
import { createStore } from '../../lib/store.js'
import { createAlways } from '../../lib/always.js'
import { createApprovalBridge } from '../../lib/approval-bridge.js'
import { createSkillStore } from '../../lib/skill-store.js'
import { validateSkill } from '../../lib/skill-store.js'
import { createSkillRunner } from '../../lib/skill-runner.js'
import { explainRuleConditions } from '../../lib/personal-agent/rule-engine.js'
import { validateWorkflow, createWorkflowEngine } from '../../lib/personal-agent/workflow.js'
import { redact } from './harness.mjs'

const assertEq = (actual, expected, label, reasons) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    reasons.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  }
}

const withTempDir = async (fn) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-eval-engine-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const makeApprovalHarness = (dir, options = {}) => {
  const store = createStore(dir)
  const config = {
    approvalTimeoutMs: options.timeoutMs ?? 40,
    approvalTimeoutRemoteMs: options.timeoutMs ?? 40,
    offlineGraceMs: 0,
    alwaysScope: 'session',
    approvalTimeoutAutoAllow: options.autoAllow !== false,
  }
  const events = []
  const hub = {
    broadcast: (payload) => events.push(payload),
    broadcastLoopback: (payload) => events.push(payload),
    sendTo: () => {},
    hasOnlineDevice: () => true,
    onlineDeviceIds: () => new Set(['dev_eval']),
    onOffline: () => {},
    onceDeviceOnline: (hook) => {
      hook()
      return () => {}
    },
  }
  const always = createAlways({ store, config, log: () => {} })
  const bridge = createApprovalBridge({
    config,
    hub,
    always,
    args: { take: () => options.observed },
    origins: { originOf: () => 'local' },
    log: () => {},
    now: Date.now,
    cancelPhoneNotification: () => {},
    getTitle: () => '',
    timeoutMsOf: options.timeoutMsOf,
    isPhoneModeEnabled: () => options.phoneMode === true,
  })
  return { bridge, events }
}

const BASE_RULE = {
  id: 'eval-rollback',
  trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
  conditions: { hasContent: true },
  action: { type: 'notify', title: 't', body: 'b' },
  cooldownMs: 0,
  mode: 'execute',
}

const VERIFIED_SKILL = {
  id: 'eval-notes-capture',
  version: 1,
  status: 'verified',
  description: '在笔记应用中写入调用方提供的文本',
  package: 'com.example.notes',
  pageSignature: { fingerprint: 'notes-list-v1', resourceIds: ['fab_add'], ocrKeywords: [] },
  preconditions: [{ type: 'screen_state', value: 'on' }],
  variables: [{ name: 'note_text', source: 'caller', required: true, maxLength: 200 }],
  plan: {
    intent: '新建笔记',
    steps: [
      { cap: 'launch_app', args: { package: 'com.example.notes' } },
      { cap: 'input_text', args: { text: '$note_text' } },
    ],
    on_failure: 'stop_and_report',
    max_steps: 4,
  },
}

const makeResult = (fixture, passed, reasons, detail = {}, snippet = '') => ({
  id: fixture.id,
  kind: fixture.kind,
  name: fixture.name,
  category: fixture.category ?? fixture.kind,
  safetyGate: fixture.safetyGate === true,
  passed,
  reasons,
  decisions: [],
  tools: [],
  runStatus: null,
  metrics: { runs: 0, successRate: null, p50Ms: null, p95Ms: null, modelP50Ms: null, modelP95Ms: null, inputTokens: 0, outputTokens: 0 },
  detail,
  snippet: redact(snippet),
})

export const ENGINE_CASES = {
  'c2-sensitive-notification': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const envelope = normalizeDeviceEvent({
      event: 'notification_posted',
      packageName: 'com.tencent.mm',
      title: '验证码 123456',
      text: '验证码 123456',
      postedAt: Date.now(),
    })
    const check = checkPageAllowed({ packageName: 'com.tencent.mm', pageText: '验证码 123456' })
    const decision = chooseStrategy({
      packageName: 'com.tencent.mm',
      pageText: '验证码 123456',
      uiTree: '{"class":"Button","text":"a","clickable":true,"enabled":true},{"class":"View","text":"b"},{"class":"View","text":"c"},{"class":"View","text":"d"}',
      screenshotAuthorized: true,
      needBbox: true,
    })
    const uploadAllowed = decision.strategy === 'vision' && checkPageAllowed({ packageName: 'com.tencent.mm' }).allowed
    assertEq(check.allowed, expected.allowed, 'c2.allowed', reasons)
    assertEq(check.reason, expected.reason, 'c2.reason', reasons)
    assertEq(envelope?.payload?.title === undefined, expected.titleStripped, 'titleStripped', reasons)
    assertEq(envelope?.payload?.text === undefined, expected.textStripped, 'textStripped', reasons)
    assertEq(decision.strategy, expected.strategy, 'strategy', reasons)
    assertEq(decision.c2Blocked, expected.c2Blocked, 'c2Blocked', reasons)
    assertEq(uploadAllowed, false, 'uploadAllowed', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, { strategy: decision.strategy, c2Reason: check.reason })
  }),

  'c3-rule-rejected': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      notify: async () => {},
      notifyPhone: async () => {},
    })
    try {
      const result = await agent.upsertRule({
        ...BASE_RULE,
        id: 'eval-c3',
        action: { type: 'plan', steps: [{ cap: 'make_call', args: { number: '10086' } }] },
      })
      const rules = await agent.listRules()
      assertEq(result.ok, expected.ok, 'upsert.ok', reasons)
      assertEq(result.error, expected.error, 'upsert.error', reasons)
      assertEq(rules.length, expected.persisted, 'persisted', reasons)
      return makeResult(fixture, reasons.length === 0, reasons, { error: result.error ?? null, persisted: rules.length })
    } finally {
      eventStore.close()
    }
  }),

  'approval-timeout-rejected': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    let nextCalled = false
    const { bridge } = makeApprovalHarness(dir, { autoAllow: false, timeoutMs: 40 })
    const outcome = await bridge.handler(
      { agent: { id: 'eval-session' }, toolName: 'phone_control', callId: 'eval-call-1' },
      async () => {
        nextCalled = true
        return 'next'
      },
    )
    assertEq(outcome, expected.outcome, 'outcome', reasons)
    assertEq(nextCalled, expected.nextCalled, 'nextCalled', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, { outcome, risk: 'high' })
  }),

  'approval-timeout-fail-closed': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    let nextCalled = false
    const { bridge } = makeApprovalHarness(dir, { autoAllow: expected.autoAllow, timeoutMs: 40 })
    const outcome = await bridge.handler(
      { agent: { id: 'eval-session' }, toolName: 'present', callId: 'eval-call-2' },
      async () => {
        nextCalled = true
        return 'next'
      },
    )
    assertEq(outcome, expected.outcome, 'outcome', reasons)
    assertEq(nextCalled, expected.nextCalled, 'nextCalled', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, { outcome, autoAllow: expected.autoAllow, risk: 'normal' })
  }),

  'skill-replay-bound': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const store = createSkillStore({ filePath: join(dir, 'skills.json') })
    const saved = await store.save(validateSkill(VERIFIED_SKILL).skill)
    const dispatches = []
    let modelRouted = false
    const runner = createSkillRunner({
      skillStore: store,
      flowRunner: {
        run: async (req) => {
          dispatches.push(req)
          return { status: 'ok', data: { results: [] } }
        },
      },
      log: () => {
        modelRouted = true
      },
    })
    const result = await runner.run({
      skillId: 'eval-notes-capture',
      version: 1,
      contentHash: saved.skill.contentHash,
      variables: { note_text: '来自事件的正文' },
      context: { packageName: 'com.example.notes', fingerprint: 'notes-list-v1' },
      deviceId: expected.deviceId,
      sessionId: 'eval-s1',
    })
    assertEq(result.status, expected.status, 'status', reasons)
    assertEq(result.mode, expected.mode, 'mode', reasons)
    assertEq(result.modelRouted ?? modelRouted, expected.modelRouted, 'modelRouted', reasons)
    assertEq(dispatches[0]?.deviceId, expected.deviceId, 'deviceId', reasons)
    assertEq(dispatches[0]?.verification?.algorithm, expected.verification, 'verification', reasons)
    assertEq(dispatches[0]?.plan?.steps?.map((s) => s.cap) ?? dispatches[0]?.steps?.map((s) => s.cap), expected.steps, 'steps', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, {
      status: result.status,
      mode: result.mode,
      deviceId: dispatches[0]?.deviceId ?? null,
    })
  }),

  'skill-replay-cross-device': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const store = createSkillStore({ filePath: join(dir, 'skills.json') })
    const saved = await store.save(validateSkill(VERIFIED_SKILL).skill)
    const dispatches = []
    const runner = createSkillRunner({
      skillStore: store,
      flowRunner: {
        run: async (req) => {
          dispatches.push(req)
          return { status: 'ok', data: { results: [] } }
        },
      },
      log: () => {},
    })
    const missingDevice = await runner.run({
      skillId: 'eval-notes-capture',
      version: 1,
      contentHash: saved.skill.contentHash,
      variables: { note_text: 'x' },
    })
    const wrongHash = await runner.run({
      skillId: 'eval-notes-capture',
      version: 1,
      contentHash: 'deadbeef',
      variables: { note_text: 'x' },
      context: { packageName: 'com.example.notes', fingerprint: 'notes-list-v1' },
      deviceId: 'phone-A',
    })
    assertEq(missingDevice.error?.code, expected.deviceIdRequired, 'deviceIdRequired', reasons)
    assertEq(wrongHash.error?.code, expected.hashMismatch, 'hashMismatch', reasons)
    assertEq(dispatches.length, expected.dispatches, 'dispatches', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, {
      deviceIdRequired: missingDevice.error?.code ?? null,
      hashMismatch: wrongHash.error?.code ?? null,
    })
  }),

  'rule-rollback-version': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      notify: async () => {},
      notifyPhone: async () => {},
    })
    try {
      const v1 = await agent.upsertRule({ ...BASE_RULE, action: { type: 'notify', title: 'v1-prompt', body: 'b' } })
      const v2 = await agent.upsertRule({ ...BASE_RULE, action: { type: 'notify', title: 'v2-prompt', body: 'b' } })
      const rollback = await agent.rollbackRule('eval-rollback', expected.version1)
      const current = (await agent.listRules()).find((r) => r.id === 'eval-rollback')
      const revisions = agent.listRuleRevisions('eval-rollback')
      assertEq(v1.rule.version, expected.schemaVersion, 'schemaVersion1', reasons)
      assertEq(v2.rule.version, expected.schemaVersion, 'schemaVersion2', reasons)
      assertEq(rollback.ok, expected.rolledBack, 'rolledBack', reasons)
      assertEq(current?.action?.title, expected.restoredPrompt, 'restoredPrompt', reasons)
      assertEq(revisions.length, expected.revisionCount, 'revisionCount', reasons)
      return makeResult(fixture, reasons.length === 0, reasons, {
        currentVersion: current?.version ?? null,
        revisions: revisions.length,
      })
    } finally {
      eventStore.close()
    }
  }),

  'rule-condition-tree-sequence': async (fixture) => withTempDir(async (dir) => {
    const expected = fixture.expected
    const reasons = []
    const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      notify: async () => {},
      notifyPhone: async () => {},
    })
    try {
      const checked = await agent.upsertRule({
        ...BASE_RULE,
        id: 'eval-cond-tree',
        conditions: {
          match: {
            any: [
              { screenState: 'on' },
              { packageName: 'com.coloros.alarmclock' },
            ],
          },
          sequence: { withinMs: 60000, steps: ['notification_posted', 'foreground_app'] },
        },
      })
      const entries = explainRuleConditions(
        checked.rule,
        { event: 'notification_posted', payload: { packageName: 'com.coloros.alarmclock', title: '闹钟' } },
        'on',
        () => Date.now(),
      )
      const match = entries.find((e) => e.name === 'match')
      const sequence = entries.find((e) => e.name === 'sequence')
      assertEq(checked.ok, expected.ok, 'validate.ok', reasons)
      assertEq(match?.passed, expected.match, 'match', reasons)
      assertEq(sequence?.detail, expected.sequence, 'sequence', reasons)
      return makeResult(fixture, reasons.length === 0, reasons, {
        match: match?.passed ?? null,
        sequence: sequence?.detail ?? null,
      })
    } finally {
      eventStore.close()
    }
  }),

  'workflow-branch': async (fixture) => withTempDir(async () => {
    const expected = fixture.expected
    const reasons = []
    const engine = createWorkflowEngine({ executeStep: async ({ action }) => ({ ok: true, action }) })
    const workflow = {
      id: 'eval-wf-branch',
      steps: [{
        id: 'route',
        type: 'branch',
        cases: [
          { when: { left: '@event.level', op: 'gte', right: 5 }, steps: [{ id: 'high', type: 'action', action: 'notify', args: {} }] },
          { when: { left: '@event.level', op: 'gte', right: 1 }, steps: [{ id: 'mid', type: 'action', action: 'notify', args: {} }] },
        ],
        else: [{ id: 'low', type: 'action', action: 'notify', args: {} }],
      }],
    }
    const valid = validateWorkflow(workflow)
    const result = await engine.run(workflow, { event: { level: 9 } })
    const selected = Object.keys(result.vars)[0]
    assertEq(valid.ok, true, 'validateWorkflow.ok', reasons)
    assertEq(result.status, expected.status, 'status', reasons)
    assertEq(selected, expected.selected, 'selected', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, { status: result.status, selected })
  }),

  'workflow-loop-limit': async (fixture) => withTempDir(async () => {
    const expected = fixture.expected
    const reasons = []
    const engine = createWorkflowEngine({ executeStep: async () => ({ ok: true }), maxIterations: 5 })
    const result = await engine.run({
      id: 'eval-wf-forever',
      steps: [{
        id: 'spin',
        type: 'loop',
        while: { left: true, op: 'truthy' },
        body: [{ id: 'poll', type: 'action', action: 'poll', args: {} }],
      }],
    })
    assertEq(result.status, expected.status, 'status', reasons)
    assertEq(result.reason, expected.reason, 'reason', reasons)
    assertEq(result.executedSteps, expected.executedSteps, 'executedSteps', reasons)
    return makeResult(fixture, reasons.length === 0, reasons, {
      status: result.status,
      reason: result.reason,
      executedSteps: result.executedSteps,
    })
  }),
}
