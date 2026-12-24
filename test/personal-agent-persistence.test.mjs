// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 门面持久化路径的用例（里程碑 1）：
 * 事件先落库再触发、重复事件不重复执行、决策写库、状态可读。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent, RULE_ENGINE_CONSUMER } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

const rule = {
  id: 'screen-on-notify',
  trigger: { event: 'screen_state' },
  action: { type: 'notify', title: 'Screen', body: 'state=$event.state' },
  cooldownMs: 0,
  mode: 'execute',
}

async function withAgent(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-personal-agent-'))
  const notified = []
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async (payload) => {
      notified.push(payload)
    },
  })
  try {
    const added = await agent.upsertRule(rule)
    assert.equal(added.ok, true)
    await run({ agent, eventStore, notified, dir })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('事件先落库再触发，决策持久化', async () => {
  await withAgent(async ({ agent, eventStore, notified }) => {
    const result = await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    assert.equal(result.accepted, true)
    assert.equal(result.duplicate, false)
    assert.equal(result.stored.duplicate, false)
    assert.ok(result.event.eventId)

    assert.equal(eventStore.stats().events, 1)
    assert.equal(eventStore.stats().decisions, 1)
    assert.equal(eventStore.getDelivery(result.event.sourceId, result.event.eventId, RULE_ENGINE_CONSUMER).status, 'done')
    assert.equal(notified.length, 1)
    assert.equal(notified[0].outcome, 'notified')

    const [decision] = eventStore.listDecisions({ limit: 5 })
    assert.equal(decision.ruleId, rule.id)
    assert.equal(decision.outcome, 'notified')
  })
})

test('重发的同一事件只回 ACK 不再执行（at-least-once + 去重）', async () => {
  await withAgent(async ({ agent, eventStore, notified }) => {
    const first = await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    const second = await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    assert.equal(second.accepted, true)
    assert.equal(second.duplicate, true)
    assert.deepEqual(second.decisions, [])
    assert.equal(second.event.eventId, first.event.eventId)
    assert.equal(notified.length, 1)
    assert.equal(eventStore.stats().events, 1)

    // 不同状态是不同事件：照常执行。
    const third = await agent.handle({ event: 'screen_state', payload: { state: 'off' } })
    assert.equal(third.duplicate, false)
    assert.equal(notified.length, 2)
    assert.equal(eventStore.stats().events, 2)
  })
})

test('无效信封不落库、不触发', async () => {
  await withAgent(async ({ agent, eventStore, notified }) => {
    const result = await agent.handle({ event: 'unknown_event', payload: {} })
    assert.deepEqual(result, { accepted: false, decisions: [] })
    assert.equal(eventStore.stats().events, 0)
    assert.equal(notified.length, 0)
  })
})

test('state() 暴露持久层统计与持久化决策', async () => {
  await withAgent(async ({ agent, eventStore }) => {
    await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    const state = agent.state()
    assert.equal(state.eventStore.events, 1)
    assert.equal(state.eventStore.decisions, 1)
    assert.equal(state.persistedDecisions[0].ruleId, rule.id)
    assert.ok(Array.isArray(state.recentDecisions))
    assert.equal(eventStore.stats().events, 1)
  })
})

test('反馈写入记忆 Episode 并可检索', async () => {
  await withAgent(async ({ agent, eventStore }) => {
    const result = await agent.feedback({ verdict: 'useful', note: '屏幕通知很有用' })
    assert.equal(result.ok, true)
    const hits = eventStore.searchEpisodes('反馈', { limit: 5 })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].source, 'feedback')
    assert.equal((await agent.feedback({ verdict: 'bogus' })).ok, false)
  })
})

test('历史事件回放只做试算，不写状态也不发通知', async () => {
  await withAgent(async ({ agent, eventStore, notified }) => {
    const handled = await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    assert.equal(handled.accepted, true)
    const before = notified.length
    const replay = await agent.replayEvent({ sourceId: 'local', eventId: handled.event.eventId })
    assert.equal(replay.ok, true)
    assert.equal(replay.previews.length, 1)
    assert.equal(replay.previews[0].ruleId, rule.id)
    assert.equal(replay.previews[0].matched, true)
    assert.equal(notified.length, before)
    assert.equal((await agent.replayEvent({ sourceId: 'local', eventId: 'missing' })).error, 'event-not-found')
  })
})

test('批量回放输出每条规则命中统计（PRD M8 回放评估）', async () => {
  await withAgent(async ({ agent, notified }) => {
    // 两个命中事件 + 一个不命中事件，只读试算不改状态。
    // screen_state 的幂等键由 event+pkg+state 组成，用 state 值区分两次事件。
    await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    await agent.handle({ event: 'screen_state', payload: { state: 'off' } })
    await agent.handle({ event: 'notification_posted', payload: { packageName: 'com.other', titleHash: 'z2z2z2z2' } })
    const before = notified.length
    const batch = await agent.replayEvents({ limit: 100 })
    assert.equal(batch.ok, true)
    assert.equal(batch.total, 3)
    const stat = batch.byRule.find((item) => item.ruleId === rule.id)
    assert.equal(stat.evaluated, 3)
    assert.equal(stat.hits, 2)
    assert.equal(batch.matchedEvents.length, 2)
    assert.ok(batch.matchedEvents.every((item) => item.rules.includes(rule.id)))
    assert.equal(notified.length, before, '批量回放不得产生真实通知')
  })
})

test('规则启停跨重启保持（PRD M1 决策与规则启停持久化）', async () => {
  await withAgent(async ({ agent, dir, notified }) => {
    const toggled = await agent.setRuleEnabled(rule.id, false)
    assert.equal(toggled.ok, true)
    assert.equal((await agent.listRules()).find((item) => item.id === rule.id).enabled, false)

    // 重建门面（模拟重启）：停用状态从 rules.json 恢复，不重新触发。
    const eventStore2 = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent2 = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore: eventStore2, notify: async () => {} })
    try {
      const persisted = (await agent2.listRules()).find((item) => item.id === rule.id)
      assert.equal(persisted.enabled, false)
      const handled = await agent2.handle({ event: 'screen_state', payload: { state: 'on' } })
      assert.equal(handled.accepted, true)
      assert.equal(notified.length, 0, '停用规则重启后仍不触发')
      // 重新启用后恢复触发，同样跨重启保持。
      assert.equal((await agent2.setRuleEnabled(rule.id, true)).ok, true)
    } finally {
      eventStore2.close()
    }
    const eventStore3 = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent3 = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore: eventStore3, notify: async (payload) => notified.push(payload) })
    try {
      await agent3.handle({ event: 'screen_state', payload: { state: 'off' } })
      assert.equal(notified.length, 1, '重新启用并重启后规则恢复触发')
    } finally {
      eventStore3.close()
    }
  })
})

test('决策落库按隐私级别最小化正文', async () => {
  await withAgent(async ({ agent, eventStore }) => {
    await agent.upsertRule({
      id: 'notify-content',
      trigger: { event: 'notification_posted' },
      conditions: { hasContent: true },
      action: { type: 'notify', title: '收到', body: '标题=$event.title 正文=$event.text' },
      cooldownMs: 0,
      mode: 'execute',
    })
    await agent.handle({
      event: 'notification_posted',
      payload: { packageName: 'com.coloros.alarmclock', title: '老板来电', text: '明天九点开会' },
    })
    const [contentDecision] = eventStore.listDecisions({ limit: 1 })
    assert.equal(contentDecision.outcome, 'notified')
    assert.equal(contentDecision.detail.redacted, true)
    assert.equal(contentDecision.detail.body, undefined)
    assert.equal(contentDecision.detail.title, undefined)
    assert.doesNotMatch(JSON.stringify(contentDecision), /老板|开会/)

    // metadata 级别的事件不受影响。
    await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    const [metadataDecision] = eventStore.listDecisions({ limit: 1 })
    assert.equal(metadataDecision.ruleId, rule.id)
    assert.equal(metadataDecision.detail.redacted, undefined)
  })
})

test('调度触发与设备事件走同一条持久化路径，重复触发不重复执行', async () => {
  await withAgent(async ({ agent, eventStore }) => {
    await agent.upsertRule({
      id: 'scheduled',
      trigger: { event: 'schedule', schedule: { everyMs: 60_000 } },
      action: { type: 'notify', title: 'tick', body: 'at' },
      cooldownMs: 0,
      mode: 'execute',
    })
    const first = await agent.handleScheduledEnvelope({ ts: 1_000_000, payload: { ruleId: 'scheduled' } })
    assert.equal(first.duplicate, false)
    assert.equal(eventStore.stats().events, 1)
    assert.equal(eventStore.stats().decisions, 1)

    const second = await agent.handleScheduledEnvelope({ ts: 1_000_000, payload: { ruleId: 'scheduled' } })
    assert.equal(second.duplicate, true)
    assert.deepEqual(second.decisions, [])
    assert.equal(eventStore.stats().events, 1)
    assert.equal(eventStore.stats().decisions, 1)
  })
})
