// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/** 反馈驱动学习（PRD M5-F8）："以后都这样"生成候选草稿，确认后才生效。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

async function withAgent(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-feedback-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
    now: () => Date.now(),
  })
  try {
    return await run({ agent, eventStore })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('反馈写 Episode，always 生成待确认规则草稿，应用后为 shadow 且审计可验', async () => {
  await withAgent(async ({ agent, eventStore }) => {
    const rule = {
      id: 'r-base',
      enabled: true,
      mode: 'shadow',
      trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock', state: 'posted' },
      conditions: { hasContent: true },
      action: { type: 'notify', title: '提醒', body: '$event.title' },
      cooldownMs: 0,
    }
    const saved = await agent.upsertRule(rule)
    assert.equal(saved.ok, true)
    eventStore.startRun({ runId: 'run-1', jobId: 'job-1', ruleId: 'r-base' })
    eventStore.finishRun('run-1', { status: 'succeeded' })

    const useful = await agent.feedback({ runId: 'run-1', verdict: 'useful' })
    assert.equal(useful.ok, true)
    assert.equal(useful.draft, null)

    const always = await agent.feedback({ runId: 'run-1', verdict: 'always', note: '以后都这样' })
    assert.equal(always.ok, true)
    assert.equal(always.draft.status, 'pending')
    assert.equal(always.draft.rule.enabled, false)
    assert.equal(always.draft.rule.mode, 'shadow')
    assert.notEqual(always.draft.rule.id, 'r-base')
    assert.equal((await agent.listRules()).length, 1)

    const drafts = agent.listFeedbackDrafts({ status: 'pending' })
    assert.equal(drafts.length, 1)
    assert.equal(drafts[0].id, always.draft.id)

    const applied = await agent.applyFeedbackDraft(always.draft.id)
    assert.equal(applied.ok, true)
    // 应用即上线（PRD M4-F6）：草稿经用户确认后 enabled + execute，否则应用无可见效果。
    assert.equal(applied.rule.enabled, true)
    assert.equal(applied.rule.mode, 'execute')
    assert.equal((await agent.listRules()).length, 2)
    assert.equal(agent.listFeedbackDrafts({ status: 'pending' }).length, 0)
    assert.equal((await agent.applyFeedbackDraft(always.draft.id)).error, 'draft-already-settled')
    assert.equal(eventStore.verifyAudit().ok, true)
  })
})

test('非法 verdict 与未知草稿被拒绝', async () => {
  await withAgent(async ({ agent }) => {
    assert.equal((await agent.feedback({ verdict: 'whatever' })).error, 'invalid-verdict')
    assert.equal((await agent.applyFeedbackDraft('draft-missing')).error, 'draft-not-found')
  })
})
