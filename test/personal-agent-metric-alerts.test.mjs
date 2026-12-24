// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/** 指标超阈值告警（PRD M8-F4）：失败率与队列积压，按告警键每日去重。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

async function withAlerts(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-alerts-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const alerts = []
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async (payload) => { alerts.push(payload) },
    alertThresholds: { maxFailureRate: 0.5, maxQueueDepth: 2 },
    now: () => Date.now(),
  })
  try {
    return await run({ agent, eventStore, alerts, dir })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('失败率与队列积压超阈值各告警一次', async () => {
  await withAlerts(async ({ agent, eventStore, alerts }) => {
    const base = Date.now() - 1000
    const rule = {
      id: 'r1',
      trigger: { event: 'notification_posted' },
      action: { type: 'notify', title: 't' },
      cooldownMs: 0,
    }
    await agent.upsertRule(rule)
    eventStore.startRun({ runId: 'run-1', jobId: 'job-1', ruleId: 'r1' })
    eventStore.finishRun('run-1', { status: 'succeeded' })
    eventStore.startRun({ runId: 'run-2', jobId: 'job-2', ruleId: 'r1' })
    eventStore.finishRun('run-2', { status: 'failed', errorCode: 'model-error' })
    eventStore.enqueueJob({ jobType: 'agent-run', payload: { ruleId: 'r1' } })
    eventStore.enqueueJob({ jobType: 'agent-run', payload: { ruleId: 'r1' } })
    const env = {
      schemaVersion: 2,
      sourceId: 'phone',
      eventId: 'evt-alert-1',
      event: 'notification_posted',
      occurredAt: new Date(base).toISOString(),
      receivedAt: new Date(base).toISOString(),
      privacyClass: 'metadata',
      payload: { packageName: 'com.coloros.alarmclock', state: 'posted', titleHash: 'aaaaaaaa' },
    }
    await agent.handle(env)
    const thresholdAlerts = alerts.filter((item) => item.outcome === 'threshold-alert')
    assert.equal(thresholdAlerts.length, 2)
    assert.deepEqual(thresholdAlerts.map((item) => item.key).sort(), ['failure-rate', 'queue-depth'])

    // 同日再次触发不重复告警。
    await agent.handle({ ...env, eventId: 'evt-alert-2', payload: { ...env.payload, titleHash: 'bbbbbbbb' } })
    assert.equal(alerts.filter((item) => item.outcome === 'threshold-alert').length, 2)
  })
})

test('未配置阈值时不发告警', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-alerts-off-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const alerts = []
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async (payload) => { alerts.push(payload) },
  })
  try {
    await agent.upsertRule({ id: 'r1', trigger: { event: 'notification_posted' }, action: { type: 'notify', title: 't' }, cooldownMs: 0 })
    await agent.handle({
      schemaVersion: 2, sourceId: 'phone', eventId: 'evt-1', event: 'notification_posted',
      occurredAt: new Date().toISOString(), receivedAt: new Date().toISOString(), privacyClass: 'metadata',
      payload: { packageName: 'com.coloros.alarmclock', state: 'posted', titleHash: 'aaaaaaaa' },
    })
    assert.equal(alerts.filter((item) => item.outcome === 'threshold-alert').length, 0)
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
