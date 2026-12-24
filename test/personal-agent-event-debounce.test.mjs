import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventDebouncer, DEFAULT_DEBOUNCE_WINDOW_MS } from '../lib/personal-agent/event-debounce.js'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

test('debouncer: 同 correlationId 在窗口内只放行一次', () => {
  let clock = 1000
  const debouncer = createEventDebouncer({ windowMs: DEFAULT_DEBOUNCE_WINDOW_MS, now: () => clock })
  const env = (correlationId, eventId) => ({ sourceId: 'phone', event: 'notification_posted', correlationId, eventId })
  assert.equal(debouncer.take(env('chat-1', 'e1')).suppressed, false)
  const second = debouncer.take(env('chat-1', 'e2'))
  assert.equal(second.suppressed, true)
  assert.equal(second.count, 2)
  clock += DEFAULT_DEBOUNCE_WINDOW_MS
  assert.equal(debouncer.take(env('chat-1', 'e3')).suppressed, false)
  assert.equal(debouncer.take(env('chat-2', 'e4')).suppressed, false)
  assert.throws(() => createEventDebouncer({ windowMs: 0 }), /invalid-debounce-window/)
})

test('debouncer: 无 correlationId 时按来源与包名折叠', () => {
  let clock = 1000
  const debouncer = createEventDebouncer({ windowMs: 1000, now: () => clock })
  const env = (packageName) => ({ sourceId: 'phone', event: 'notification_posted', payload: { packageName } })
  assert.equal(debouncer.take(env('com.a')).suppressed, false)
  assert.equal(debouncer.take(env('com.a')).suppressed, true)
  assert.equal(debouncer.take(env('com.b')).suppressed, false)
  clock = 5000
  assert.equal(debouncer.take(env('com.a')).suppressed, false)
  assert.ok(debouncer.size() <= 500)
})

test('门面接入去抖：窗口内第二条事件不落库也不触发规则', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-debounce-'))
  const store = createEventStore({ filePath: join(dir, 'events.sqlite') })
  try {
    const decisions = []
    const agent = createPersonalAgent({
      eventStore: store,
      rulesFilePath: `${dir}/rules.json`,
      debounceWindowMs: 5000,
      now: () => 1_000_000,
      notify: async () => {},
    })
    await agent.upsertRule({
      id: 'rule-debounce',
      name: '去抖规则',
      trigger: { event: 'notification_posted' },
      action: { type: 'notify', title: '命中' },
    })
    const event = (eventId) => ({
      event: 'notification_posted',
      packageName: 'com.coloros.alarmclock',
      titleHash: 'aaaaaaaa',
      state: 'posted',
      eventId,
      correlationId: 'thread-1',
    })
    const first = await agent.handle(event('evt-1'))
    assert.equal(first.suppressed, undefined)
    assert.ok(first.decisions.some((d) => d.outcome === 'notified' || d.outcome === 'executed'))
    const second = await agent.handle(event('evt-2'))
    assert.equal(second.suppressed, true)
    assert.equal(second.decisions.length, 0)
    assert.equal(store.listEvents({ limit: 20 }).length, 1)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})
