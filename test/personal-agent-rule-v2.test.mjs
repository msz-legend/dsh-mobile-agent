// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 规则 Schema v2：when/do 输入别名与条件树（all/any 嵌套叶子谓词）。
 * 规范化后仍存 v1 字段结构，引擎完全向后兼容。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateRule } from '../lib/personal-agent/rules-store.js'
import { createRuleEngine } from '../lib/personal-agent/rule-engine.js'

const base = (overrides = {}) => ({
  id: 'r1',
  trigger: { event: 'notification_posted' },
  action: { type: 'notify', title: 't', body: 'b' },
  ...overrides,
})

test('when/do 别名规范化为 version 2 规则', () => {
  const checked = validateRule({
    id: 'r1',
    when: { event: 'notification_posted', hasContent: true },
    do: { type: 'notify', title: 't' },
  })
  assert.equal(checked.ok, true)
  assert.equal(checked.rule.version, 2)
  assert.equal(checked.rule.trigger.event, 'notification_posted')
  assert.equal(checked.rule.conditions.hasContent, true)
  assert.equal(checked.rule.action.type, 'notify')
})

test('规则可读名称 name：保留去空白后的值、缺省不出现、超长截断', () => {
  const named = validateRule(base({ name: '  微信重要消息提醒  ' }))
  assert.equal(named.ok, true)
  assert.equal(named.rule.name, '微信重要消息提醒')
  const unnamed = validateRule(base())
  assert.equal(unnamed.ok, true)
  assert.equal(Object.hasOwn(unnamed.rule, 'name'), false)
  const blank = validateRule(base({ name: '   ' }))
  assert.equal(Object.hasOwn(blank.rule, 'name'), false)
  const long = validateRule(base({ name: '长'.repeat(200) }))
  assert.equal(long.ok, true)
  assert.equal(long.rule.name.length, 80)
})

test('条件树校验：嵌套合法、空组/未知键/过深/事件不匹配都拒绝', () => {
  const withMatch = (match) => validateRule(base({ conditions: { match } }))
  assert.equal(
    withMatch({ all: [{ titleContains: 'a' }, { any: [{ screenState: 'on' }, { packageName: 'com.x' }] }] }).ok,
    true,
  )
  assert.equal(withMatch({ all: [] }).error, 'invalid-condition-group')
  assert.equal(withMatch({ bogus: 1 }).error, 'invalid-condition-key')
  assert.equal(withMatch({ titleContains: 'a', extra: 1 }).error, 'invalid-condition-key')
  let deep = { titleContains: 'a' }
  for (let i = 0; i < 5; i += 1) deep = { all: [deep] }
  assert.equal(withMatch(deep).error, 'condition-too-deep')
  const nonNotification = validateRule(
    base({ trigger: { event: 'screen_state' }, conditions: { match: { hasContent: true } } }),
  )
  assert.equal(nonNotification.error, 'has-content-requires-notification')
})

test('条件树参与匹配：any、标题与屏幕状态', async () => {
  const rule = {
    id: 'r1',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: {
      packageAllowlist: [],
      hasContent: false,
      match: { any: [{ titleContains: '账单' }, { all: [{ screenState: 'on' }, { titleContains: '闹钟' }] }] },
    },
    action: { type: 'notify', title: '命中' },
    cooldownMs: 0,
  }
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (notice) => notifications.push(notice),
  })
  const env = (title) => ({
    event: 'notification_posted',
    ts: Date.now(),
    dedupeKey: `k-${title}`,
    payload: { packageName: 'com.example.app', title, text: 'x', state: 'posted' },
  })
  await engine.handleEnvelope(env('本月账单'))
  await engine.handleEnvelope(env('闹钟'))
  await engine.handleEnvelope({ event: 'screen_state', ts: Date.now(), dedupeKey: 's1', payload: { state: 'on' } })
  await engine.handleEnvelope(env('闹钟'))
  await engine.handleEnvelope({ event: 'screen_state', ts: Date.now(), dedupeKey: 's2', payload: { state: 'off' } })
  await engine.handleEnvelope(env('闹钟'))
  await engine.handleEnvelope(env('无关'))
  assert.equal(notifications.length, 2)
})

test('事件序列条件：按顺序在窗口内出现才触发', async () => {
  const seq = { withinMs: 10_000, steps: ['notification_posted', 'foreground_app'] }
  assert.equal(validateRule(base({ conditions: { sequence: seq } })).ok, true)
  assert.equal(validateRule(base({ conditions: { sequence: { withinMs: 10, steps: seq.steps } } })).error, 'invalid-sequence-window')
  assert.equal(validateRule(base({ conditions: { sequence: { withinMs: 10_000, steps: ['notification_posted'] } } })).error, 'invalid-sequence-steps')
  assert.equal(validateRule(base({ conditions: { sequence: { withinMs: 10_000, steps: ['notification_posted', 'nope'] } } })).error, 'invalid-sequence-steps')

  let clock = 1_000_000
  const notifications = []
  const rule = {
    id: 'r-seq',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'foreground_app' },
    conditions: { sequence: seq },
    action: { type: 'notify', title: '序列命中' },
    cooldownMs: 0,
  }
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (n) => notifications.push(n),
    now: () => clock,
  })
  const post = (event, key, payload) => engine.handleEnvelope({ event, ts: clock, dedupeKey: key, payload })
  assert.deepEqual((await post('foreground_app', 's1', { packageName: 'com.example' })).decisions.map((d) => d.outcome), ['sequence-pending'])
  await post('notification_posted', 's2', { packageName: 'com.example' })
  assert.deepEqual((await post('foreground_app', 's3', { packageName: 'com.example' })).decisions.map((d) => d.outcome), ['notified'])
  clock += 11_000
  await post('notification_posted', 's4', { packageName: 'com.example' })
  clock += 11_000
  assert.deepEqual((await post('foreground_app', 's5', { packageName: 'com.example' })).decisions.map((d) => d.outcome), ['sequence-pending'])
  assert.equal(notifications.length, 1)
})

test('决策解释：逐项列出触发与条件判定，用于活动时间线', async () => {
  const rule = {
    id: 'r-explain',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: { packageAllowlist: ['com.example'], screenState: 'on', timeWindow: { from: '00:00', to: '23:59' } },
    action: { type: 'notify', title: 'x' },
    cooldownMs: 0,
  }
  const engine = createRuleEngine({ rulesStore: { listEnabled: async () => [] }, now: () => new Date(2026, 11, 24, 10, 0).getTime() })
  const env = { event: 'notification_posted', dedupeKey: 'ex1', payload: { packageName: 'com.example' } }
  const preview = await engine.preview(rule, env)
  assert.equal(preview.matched, true)
  assert.equal(preview.allowed, true)
  const names = preview.explain.map((item) => item.name)
  assert.ok(names.includes('trigger.event'))
  assert.ok(names.includes('packageAllowlist'))
  assert.ok(names.includes('screenState'))
  assert.ok(names.includes('timeWindow'))
  assert.equal(preview.explain.find((item) => item.name === 'packageAllowlist').passed, true)
  assert.equal(preview.explain.find((item) => item.name === 'screenState').passed, false)
  assert.equal(preview.explain.find((item) => item.name === 'timeWindow').passed, null)

  const bad = await engine.preview(rule, { event: 'notification_posted', dedupeKey: 'ex2', payload: { packageName: 'com.other' } })
  assert.equal(bad.matched, false)
  assert.equal(bad.explain.find((item) => item.name === 'packageAllowlist').passed, false)
})

test('调度触发校验：间隔有下限、时刻格式严格、不能带事件字段', () => {
  const withTrigger = (trigger) => validateRule(base({ trigger }))
  assert.equal(withTrigger({ event: 'schedule', schedule: { everyMs: 60_000 } }).ok, true)
  assert.equal(withTrigger({ event: 'schedule', schedule: { at: '07:30' } }).ok, true)
  assert.equal(withTrigger({ event: 'schedule', schedule: { everyMs: 30_000 } }).error, 'invalid-schedule-interval')
  assert.equal(withTrigger({ event: 'schedule', schedule: { at: '7:00' } }).error, 'invalid-schedule')
  assert.equal(withTrigger({ event: 'schedule' }).error, 'invalid-schedule')
  assert.equal(
    withTrigger({ event: 'schedule', packageName: 'com.x', schedule: { everyMs: 60_000 } }).error,
    'schedule-trigger-no-event-fields',
  )
  // 错过触发策略：合法值保留，非法值拒绝（PRD M3-F3）。
  assert.equal(withTrigger({ event: 'schedule', schedule: { everyMs: 60_000, missPolicy: 'catch-up' } }).ok, true)
  assert.equal(withTrigger({ event: 'schedule', schedule: { everyMs: 60_000, missPolicy: 'skip' } }).ok, true)
  assert.equal(withTrigger({ event: 'schedule', schedule: { everyMs: 60_000, missPolicy: 'explode' } }).error, 'invalid-schedule-miss-policy')
})

test('调度事件只触发产生它的那条规则', async () => {
  const rule = (id) => ({
    id,
    enabled: true,
    mode: 'execute',
    trigger: { event: 'schedule', schedule: { everyMs: 60_000 } },
    conditions: { packageAllowlist: [], hasContent: false },
    action: { type: 'notify', title: id },
    cooldownMs: 0,
  })
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule('r1'), rule('r2')] },
    notify: async (notice) => notifications.push(notice),
  })
  await engine.handleEnvelope({ event: 'schedule', ts: Date.now(), dedupeKey: 's|r1|1', payload: { ruleId: 'r1' } })
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title, 'r1')
})

test('计数条件：窗口内达到阈值才动作', async () => {
  const rule = {
    id: 'r-count',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: { packageAllowlist: [], hasContent: false, count: { withinMs: 60_000, atLeast: 2 } },
    action: { type: 'notify', title: '达到阈值' },
    cooldownMs: 0,
  }
  let clock = 1_000_000
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (notice) => notifications.push(notice),
    now: () => clock,
  })
  const env = (key) => ({
    event: 'notification_posted',
    ts: clock,
    dedupeKey: key,
    payload: { packageName: 'com.example.app', text: 'x', state: 'posted' },
  })
  assert.deepEqual((await engine.handleEnvelope(env('a'))).decisions.map((d) => d.outcome), ['count-pending'])
  assert.deepEqual((await engine.handleEnvelope(env('b'))).decisions.map((d) => d.outcome), ['notified'])
  clock += 61_000
  assert.deepEqual((await engine.handleEnvelope(env('c'))).decisions.map((d) => d.outcome), ['count-pending'])
  assert.equal(notifications.length, 1)

  assert.equal(validateRule(base({ conditions: { count: { withinMs: 10, atLeast: 1 } } })).error, 'invalid-count-window')
  assert.equal(validateRule(base({ conditions: { count: { withinMs: 5000, atLeast: 0 } } })).error, 'invalid-count-threshold')
  assert.equal(validateRule(base({ conditions: { count: 'x' } })).error, 'invalid-count')
  assert.equal(validateRule(base({ conditions: { count: { withinMs: 5000, atLeast: 3 } } })).ok, true)
})

test('复合规则 10+ 事件夹具：计数窗口与冷却叠加的行为序列', async () => {
  const rule = {
    id: 'r-storm',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: { packageAllowlist: [], hasContent: false, count: { withinMs: 60_000, atLeast: 3 } },
    action: { type: 'notify', title: '风暴摘要' },
    cooldownMs: 10_000,
  }
  let clock = 2_000_000
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (notice) => notifications.push(notice),
    now: () => clock,
  })
  const env = (index) => ({
    event: 'notification_posted',
    ts: clock,
    dedupeKey: `storm-${index}`,
    payload: { packageName: 'com.example.app', text: `msg-${index}`, state: 'posted' },
  })
  // 10 个事件间隔 1s：1、2 计数未达；3 起计数满足即逐个触发。
  // 引擎冷却按（规则×事件内容指纹）计，风暴抑制由令牌桶限流负责，这是设计分工。
  const outcomes = []
  for (let index = 0; index < 10; index += 1) {
    const result = await engine.handleEnvelope(env(index))
    outcomes.push(...result.decisions.map((decision) => decision.outcome))
    clock += 1_000
  }
  assert.deepEqual(outcomes.slice(0, 2), ['count-pending', 'count-pending'])
  assert.deepEqual(outcomes.slice(2), Array(8).fill('notified'))
  assert.equal(notifications.length, 8)
  // 冷却过期 + 计数窗口仍满足：第 11 个事件再次触发。
  clock += 10_000
  assert.deepEqual((await engine.handleEnvelope(env(10))).decisions.map((decision) => decision.outcome), ['notified'])
  assert.equal(notifications.length, 9)
  // 同一内容的事件在冷却期内重复投递：按（规则×内容指纹）节流。
  clock += 1_000
  assert.deepEqual((await engine.handleEnvelope(env(10))).decisions.map((decision) => decision.outcome), ['throttled'])
  assert.equal(notifications.length, 9)
})

test('时间窗条件：支持跨午夜，窗口外不动作', async () => {
  const rule = {
    id: 'r-window',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: { packageAllowlist: [], hasContent: false, timeWindow: { from: '22:00', to: '07:00' } },
    action: { type: 'notify', title: '夜间通知' },
    cooldownMs: 0,
  }
  let clock = new Date(2026, 11, 24, 23, 0).getTime()
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (notice) => notifications.push(notice),
    now: () => clock,
  })
  const env = (key) => ({
    event: 'notification_posted',
    ts: clock,
    dedupeKey: key,
    payload: { packageName: 'com.example.app', text: 'x', state: 'posted' },
  })
  assert.deepEqual((await engine.handleEnvelope(env('a'))).decisions.map((d) => d.outcome), ['notified'])
  clock = new Date(2026, 11, 25, 6, 30).getTime()
  assert.deepEqual((await engine.handleEnvelope(env('b'))).decisions.map((d) => d.outcome), ['notified'])
  clock = new Date(2026, 11, 25, 12, 0).getTime()
  assert.deepEqual((await engine.handleEnvelope(env('c'))).decisions.map((d) => d.outcome), ['outside-time-window'])
  assert.equal(notifications.length, 2)
  const preview = await engine.preview(rule, env('d'))
  assert.equal(preview.reason, 'outside-time-window')

  assert.equal(validateRule(base({ conditions: { timeWindow: { from: '25:00', to: '07:00' } } })).error, 'invalid-time-window')
  assert.equal(validateRule(base({ conditions: { timeWindow: { from: '07:00', to: '07:00' } } })).error, 'invalid-time-window')
  assert.equal(validateRule(base({ conditions: { timeWindow: { from: '09:00', to: '17:30' } } })).ok, true)
})

test('乱序的旧屏幕事件不覆盖较新状态', async () => {
  const engine = createRuleEngine({ rulesStore: { listEnabled: async () => [] } })
  await engine.handleEnvelope({
    event: 'screen_state', occurredAt: '2026-12-24T10:00:00.000Z', dedupeKey: 's1', payload: { state: 'on' },
  })
  assert.equal(engine.getScreenState(), 'on')
  await engine.handleEnvelope({
    event: 'screen_state', occurredAt: '2026-12-24T09:59:00.000Z', dedupeKey: 's2', payload: { state: 'off' },
  })
  assert.equal(engine.getScreenState(), 'on')
  await engine.handleEnvelope({
    event: 'screen_state', occurredAt: '2026-12-24T10:01:00.000Z', dedupeKey: 's3', payload: { state: 'off' },
  })
  assert.equal(engine.getScreenState(), 'off')
})

test('记忆动作：校验文本与敏感级，占位符要求 hasContent', () => {
  const valid = validateRule(base({ action: { type: 'memory', text: '季度目标：完成个人智能体' } }))
  assert.equal(valid.ok, true)
  assert.equal(valid.rule.action.type, 'memory')
  assert.equal(valid.rule.action.text, '季度目标：完成个人智能体')

  assert.equal(validateRule(base({ action: { type: 'memory', text: '  ' } })).error, 'invalid-memory-text')
  assert.equal(validateRule(base({ action: { type: 'memory', text: 'x'.repeat(2001) } })).error, 'invalid-memory-text')
  assert.equal(validateRule(base({ action: { type: 'memory', text: 'x', sensitivity: 'secret' } })).error, 'invalid-memory-sensitivity')
  assert.equal(validateRule(base({ action: { type: 'memory', text: 'x', sensitivity: 'sensitive' } })).ok, true)
  assert.equal(
    validateRule(base({ action: { type: 'memory', text: '记住 $event.title' } })).error,
    'content-placeholders-require-has-content',
  )
})

test('记忆动作：execute 模式写入 Episode，shadow 模式只记决策', async () => {
  const written = []
  const rulesOf = (mode) => [
    { id: 'm1', enabled: true, mode, trigger: { event: 'screen_state' }, conditions: {}, action: { type: 'memory', text: '屏幕亮起' } },
  ]
  const storeOf = (list) => ({ listEnabled: () => list, get: (id) => list.find((rule) => rule.id === id) })

  const execute = createRuleEngine({
    rulesStore: storeOf(rulesOf('execute')),
    notify: async () => {},
    recordMemory: async ({ text }) => {
      written.push(text)
      return { saved: true, episodeId: 'ep-1' }
    },
  })
  const result = await execute.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.deepEqual(written, ['屏幕亮起'])
  assert.ok(result.decisions.some((decision) => decision.outcome === 'memory-written'))

  const shadow = createRuleEngine({
    rulesStore: storeOf(rulesOf('shadow')),
    notify: async () => {},
    recordMemory: async () => {
      written.push('shadow')
      return { saved: true }
    },
  })
  await shadow.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.deepEqual(written, ['屏幕亮起'])
})

test('webhook 动作：只允许 https 静态地址，body 受内容约束', () => {
  const valid = validateRule(base({ action: { type: 'webhook', url: 'https://example.com/hook', body: { note: 'hi' } } }))
  assert.equal(valid.ok, true)
  assert.equal(valid.rule.action.url, 'https://example.com/hook')
  assert.equal(validateRule(base({ action: { type: 'webhook', url: 'http://example.com' } })).error, 'webhook-requires-https')
  assert.equal(validateRule(base({ action: { type: 'webhook', url: 'not a url' } })).error, 'invalid-webhook-url')
  assert.equal(validateRule(base({ action: { type: 'webhook', url: 'https://u:p@example.com' } })).error, 'webhook-url-credentials')
  assert.equal(
    validateRule(base({ action: { type: 'webhook', url: 'https://example.com', body: { text: '$event.title' } } })).error,
    'content-placeholders-require-has-content',
  )
})

test('webhook 动作：execute 发送并记录状态，shadow 不发送', async () => {
  const sent = []
  const rulesOf = (mode) => [
    { id: 'w1', enabled: true, mode, trigger: { event: 'screen_state' }, conditions: {}, action: { type: 'webhook', url: 'https://example.com/hook', webhookBody: { note: 'screen' } } },
  ]
  const storeOf = (list) => ({ listEnabled: () => list, get: (id) => list.find((rule) => rule.id === id) })
  const sendWebhook = async ({ rule, body }) => {
    sent.push({ url: rule.action.url, body })
    return { status: 204 }
  }

  const execute = createRuleEngine({ rulesStore: storeOf(rulesOf('execute')), notify: async () => {}, sendWebhook })
  const result = await execute.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.deepEqual(sent, [{ url: 'https://example.com/hook', body: { note: 'screen' } }])
  assert.ok(result.decisions.some((decision) => decision.outcome === 'webhook-sent'))

  const shadow = createRuleEngine({ rulesStore: storeOf(rulesOf('shadow')), notify: async () => {}, sendWebhook })
  await shadow.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.equal(sent.length, 1)
})

test('规则优先级：校验范围并决定执行顺序', async () => {
  assert.equal(validateRule(base({ priority: 5 })).rule.priority, 5)
  assert.equal(validateRule(base({ priority: 0 })).rule.priority, 0)
  assert.equal(validateRule(base({ priority: 101 })).error, 'invalid-priority')
  assert.equal(validateRule(base({ priority: 'high' })).error, 'invalid-priority')

  const order = []
  const rule = (id, priority) => ({
    id,
    priority,
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: {},
    action: { type: 'notify', title: id, body: '' },
    cooldownMs: 0,
  })
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule('low', 0), rule('high', 10), rule('mid', 5)] },
    notify: async (payload) => {
      if (payload.title !== undefined) order.push(payload.title)
    },
    now: () => 1_000_000,
  })
  await engine.handleEnvelope({ event: 'notification_posted', payload: { packageName: 'com.example' }, dedupeKey: 'p1' })
  assert.deepEqual(order, ['high', 'mid', 'low'])
})

test('运行时注册自定义动作，与内置动作同一分发', async () => {
  const calls = []
  const engine = createRuleEngine({
    rulesStore: {
      listEnabled: async () => [
        { id: 'r-custom', enabled: true, mode: 'execute', trigger: { event: 'screen_state' }, conditions: {}, action: { type: 'custom' }, cooldownMs: 0 },
      ],
    },
    now: () => 1_000_000,
  })
  assert.equal(engine.listActions().includes('custom'), false)
  assert.throws(() => engine.registerAction('', () => {}))
  engine.registerAction('custom', async ({ rule, env, decisions }) => {
    calls.push([rule.id, env.event])
    decisions.push({ ruleId: rule.id, outcome: 'custom-done' })
  })
  assert.equal(engine.listActions().includes('custom'), true)

  const result = await engine.handleEnvelope({ event: 'screen_state', payload: { state: 'on' }, dedupeKey: 'c1' })
  assert.deepEqual(calls, [['r-custom', 'screen_state']])
  assert.deepEqual(result.decisions.map((item) => item.outcome), ['custom-done'])
})

test('条件树 not：取反单个子节点，非法形状拒绝', async () => {
  const withMatch = (match) => base({ conditions: { match } })
  const checked = validateRule(withMatch({ not: [{ packageName: 'com.other' }] }))
  assert.equal(checked.ok, true)
  assert.deepEqual(checked.rule.conditions.match, { not: [{ packageName: 'com.other' }] })
  assert.equal(validateRule(withMatch({ not: [] })).error, 'invalid-condition-not')
  assert.equal(validateRule(withMatch({ not: [{ packageName: 'a' }, { packageName: 'b' }] })).error, 'invalid-condition-not')
  // 嵌套在 all 里也参与深度与节点计数。
  assert.equal(validateRule(withMatch({ all: [{ not: [{ hasContent: true }] }] })).ok, true)

  const rule = { id: 'r-not', trigger: { event: 'notification_posted' }, conditions: { match: { not: [{ packageName: 'com.other' }] } }, action: { type: 'notify', message: 'x' } }
  const engine = createRuleEngine({ rulesStore: { listEnabled: async () => [] }, now: () => 1_000_000 })
  const env = (pkg) => ({ event: 'notification_posted', payload: { packageName: pkg, title: 't' }, dedupeKey: `d-${pkg}` })
  assert.equal((await engine.preview(rule, env('com.coloros.alarmclock'))).matched, true)
  assert.equal((await engine.preview(rule, env('com.other'))).matched, false)
})

test('kind 条件区分同一外部通道里的事件类型', async () => {
  assert.equal(
    validateRule(base({ trigger: { event: 'webhook' }, conditions: { match: { kind: 'calendar' } } })).ok,
    true,
  )
  assert.equal(validateRule(base({ conditions: { match: { kind: '' } } })).error, 'invalid-condition-kind')

  const rule = {
    id: 'r-kind',
    trigger: { event: 'webhook' },
    conditions: { match: { kind: 'calendar' } },
    action: { type: 'notify', title: '日历' },
    cooldownMs: 0,
    enabled: true,
  }
  const notifications = []
  const engine = createRuleEngine({ rulesStore: { listEnabled: async () => [rule] }, notify: async (n) => notifications.push(n) })
  const env = (kind, key) => ({ event: 'webhook', ts: Date.now(), dedupeKey: key, payload: { kind } })
  await engine.handleEnvelope(env('calendar', 'c1'))
  await engine.handleEnvelope(env('email', 'c2'))
  await engine.handleEnvelope(env('calendar', 'c3'))
  assert.equal(notifications.length, 2)
})

test('fromContains 条件识别外部事件发件人（新浪邮件场景）', async () => {
  // 校验：webhook 事件可用；通知事件禁用；类型非法拒绝。
  assert.equal(
    validateRule(base({ trigger: { event: 'webhook' }, conditions: { fromContains: 'sina.com' } })).ok,
    true,
  )
  assert.equal(
    validateRule(base({ trigger: { event: 'notification_posted' }, conditions: { fromContains: 'sina.com' } })).error,
    'from-contains-requires-webhook',
  )
  assert.equal(validateRule(base({ conditions: { fromContains: '' } })).error, 'invalid-condition-from-contains')
  assert.equal(validateRule(base({ conditions: { fromContains: 123 } })).error, 'invalid-condition-from-contains')
  assert.equal(
    validateRule(base({ trigger: { event: 'webhook' }, conditions: { match: { fromContains: 'x'.repeat(121) } } })).error,
    'invalid-condition-from-contains',
  )

  const rule = {
    id: 'r-sina',
    trigger: { event: 'webhook' },
    conditions: { hasContent: true, match: { all: [{ kind: 'email-unread' }, { fromContains: 'sina.com' }] } },
    action: { type: 'notify', title: '新浪邮件：$event.title' },
    cooldownMs: 0,
    enabled: true,
  }
  const notifications = []
  const engine = createRuleEngine({ rulesStore: { listEnabled: async () => [rule] }, notify: async (n) => notifications.push(n) })
  const env = (from, title, key) => ({
    event: 'webhook',
    ts: Date.now(),
    dedupeKey: key,
    payload: { kind: 'email-unread', from, title },
  })
  await engine.handleEnvelope(env('news@sina.com', '账户提醒', 'e1'))
  await engine.handleEnvelope(env('friend@qq.com', '普通邮件', 'e2'))
  await engine.handleEnvelope(env('noreply@sina.cn', '误匹配域名', 'e3'))
  // 只有 sina.com 命中；sina.cn 是不同域名字符串，不包含 "sina.com"。
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].title.includes('账户提醒'), true)
})

test('规则生效区间 validFrom/validTo：校验与边界判定', async () => {
  const checked = validateRule(base({ validFrom: '2026-12-24T00:00:00Z', validTo: '2026-12-25T00:00:00Z' }))
  assert.equal(checked.ok, true)
  assert.equal(checked.rule.validFrom, '2026-12-24T00:00:00.000Z')
  assert.equal(checked.rule.validTo, '2026-12-25T00:00:00.000Z')
  assert.equal(validateRule(base({ validFrom: 'not-a-date' })).error, 'invalid-valid-from')
  assert.equal(validateRule(base({ validTo: 123 })).error, 'invalid-valid-to')
  assert.equal(validateRule(base({ validFrom: '2026-12-25T00:00:00Z', validTo: '2026-12-24T00:00:00Z' })).error, 'invalid-valid-range')

  const rule = {
    id: 'r-validity',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: {},
    action: { type: 'notify', title: '有效' },
    cooldownMs: 0,
    validFrom: '2026-12-24T00:00:00.000Z',
    validTo: '2026-12-24T02:00:00.000Z',
  }
  let clock = Date.parse('2026-12-23T23:59:59.000Z')
  const notifications = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule] },
    notify: async (n) => notifications.push(n),
    now: () => clock,
  })
  const env = (key) => ({ event: 'notification_posted', ts: clock, dedupeKey: key, payload: { packageName: 'com.example' } })
  assert.deepEqual((await engine.handleEnvelope(env('v1'))).decisions.map((d) => d.outcome), ['outside-validity'])
  assert.equal((await engine.preview(rule, env('v2'))).reason, 'outside-validity')
  clock = Date.parse('2026-12-24T00:00:00.000Z')
  assert.deepEqual((await engine.handleEnvelope(env('v3'))).decisions.map((d) => d.outcome), ['notified'])
  clock = Date.parse('2026-12-24T02:00:00.000Z')
  assert.deepEqual((await engine.handleEnvelope(env('v4'))).decisions.map((d) => d.outcome), ['notified'])
  clock = Date.parse('2026-12-24T02:00:01.000Z')
  assert.deepEqual((await engine.handleEnvelope(env('v5'))).decisions.map((d) => d.outcome), ['outside-validity'])
  assert.equal(notifications.length, 2)
})
