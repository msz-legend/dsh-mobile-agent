// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 规则版本历史与回滚：每次写入追加一版，回滚本身也记一版。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

test('规则每次写入都有版本，回滚恢复旧版并追加新版本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rule-revisions-'))
  const eventStore = createEventStore({ filePath: join(dir, 'pa.sqlite') })
  try {
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
    })
    const rule = (title) => ({
      id: 'r1',
      trigger: { event: 'notification_posted' },
      action: { type: 'notify', title },
    })
    assert.equal((await agent.upsertRule(rule('一'))).ok, true)
    assert.equal((await agent.upsertRule(rule('二'))).ok, true)
    const revisions = agent.listRuleRevisions('r1')
    assert.equal(revisions.length, 2)
    assert.equal(revisions[0].version, 2)
    assert.equal(revisions[0].rule.action.title, '二')

    const rolled = await agent.rollbackRule('r1', 1)
    assert.equal(rolled.ok, true)
    assert.equal(rolled.rule.action.title, '一')
    assert.equal((await agent.listRules())[0].action.title, '一')
    assert.equal(agent.listRuleRevisions('r1')[0].version, 3)

    assert.deepEqual(await agent.rollbackRule('r1', 99), { ok: false, error: 'revision-not-found' })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('规则版本保留上限：prune 只保留最近 50 版', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rule-revisions-'))
  const eventStore = createEventStore({ filePath: join(dir, 'pa.sqlite') })
  try {
    const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore })
    for (let i = 0; i < 55; i += 1) {
      const result = await agent.upsertRule({ id: 'r1', trigger: { event: 'notification_posted' }, action: { type: 'notify', title: `v${i}` } })
      assert.equal(result.ok, true)
    }
    assert.equal(agent.listRuleRevisions('r1', { limit: 100 }).length, 55)
    eventStore.prune()
    const kept = agent.listRuleRevisions('r1', { limit: 100 })
    assert.equal(kept.length, 50)
    assert.equal(kept[0].version, 55)
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
