// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Agent Inbox：结果的持久落点。覆盖写入、优先级排序、状态过滤、已读与清理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventStore } from '../lib/personal-agent/event-store.js'

test('Inbox：写入、优先级排序、状态过滤、已读与清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inbox-'))
  const store = createEventStore({ filePath: join(dir, 'events.sqlite') })
  try {
    const low = store.addInboxItem({ kind: 'result', ruleId: 'r1', runId: 'run-1', title: '完成 A', body: '摘要 A' })
    const high = store.addInboxItem({ kind: 'failure', ruleId: 'r2', title: '失败 B', priority: 1 })
    store.addInboxItem({ kind: 'result', ruleId: 'r3', title: '完成 C' })

    const unread = store.listInbox({ status: 'unread' })
    assert.equal(unread.length, 3)
    assert.equal(unread[0].id, high, '高优先级排最前')
    assert.equal(unread[0].kind, 'failure')
    assert.equal(unread.find((item) => item.id === low).runId, 'run-1')

    assert.equal(store.markInboxRead(low), true)
    assert.equal(store.markInboxRead(low), false, '重复标记不再生效')
    assert.equal(store.listInbox({ status: 'unread' }).length, 2)
    assert.equal(store.listInbox({ status: 'read' })[0].id, low)
    assert.equal(store.listInbox({ status: 'read' })[0].readAt > 0, true)

    assert.equal(store.listInbox({ limit: 1 }).length, 1)
    // 关键字检索匹配标题或正文，% 与 _ 按字面量处理。
    assert.equal(store.listInbox({ q: '摘要' }).length, 1)
    assert.equal(store.listInbox({ q: '完成', status: 'unread' }).length, 1)
    assert.equal(store.listInbox({ q: '完成', status: 'read' }).length, 1)
    assert.equal(store.listInbox({ q: '100%' }).length, 0)
    assert.equal(store.countInbox({ status: 'unread' }), 2)
    assert.equal(store.countInbox({ status: 'read' }), 1)
    assert.equal(store.countInbox(), 3)
    assert.equal(store.deleteInboxItem(high), true)
    assert.equal(store.deleteInboxItem(high), false)
    assert.equal(store.countInbox(), 2)
    const pruned = store.prune()
    assert.equal(typeof pruned.inbox, 'number')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Inbox：未读条目超过上限时先淘汰低优先级旧条目', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inbox-cap-'))
  const store = createEventStore({ filePath: join(dir, 'events.sqlite'), maxInboxItems: 2 })
  try {
    const oldest = store.addInboxItem({ kind: 'result', title: '旧的低优先级' })
    const important = store.addInboxItem({ kind: 'failure', title: '高优先级', priority: 5 })
    const newest = store.addInboxItem({ kind: 'result', title: '新的低优先级' })

    const pruned = store.prune()
    assert.equal(pruned.inbox, 1)
    assert.equal(store.countInbox(), 2)
    assert.deepEqual(
      store.listInbox().map((item) => item.id),
      [important, newest],
    )
    assert.equal(store.listInbox().some((item) => item.id === oldest), false)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
