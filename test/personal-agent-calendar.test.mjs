// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 日历连接器的 ICS 解析：窗口过滤、时区处理策略、折叠行与转义文本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createCalendarPoller, parseIcs, parseIcsDate, parseIcsDuration } from '../lib/personal-agent/calendar-source.js'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

const ics = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'UID:evt-1',
  'DTSTART:20260101T090000Z',
  'DTEND:20260101T100000Z',
  'SUMMARY:团队周会\\, 会议室 A',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:evt-2',
  'DTSTART;VALUE=DATE:20260102',
  'SUMMARY:全天假期',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:evt-3',
  'DTSTART;TZID=Asia/Shanghai:20260101T080000',
  'SUMMARY:带时区的事件',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:evt-4',
  'DTSTART:20200101T090000Z',
  'SUMMARY:很久以前',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'DTSTART:20260101T090000Z',
  'SUMMARY:没有 UID',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:evt-5',
  'DTSTART:20260101T093000Z',
  'SUMMARY:折行',
  ' 摘要续行',
  'END:VEVENT',
  'END:VCALENDAR',
  '',
].join('\r\n')

test('ICS 解析：窗口过滤、全天事件、时区跳过、折叠行与转义', () => {
  const now = Date.UTC(2026, 0, 1, 8, 30, 0)
  const items = parseIcs(ics, { now, horizonMs: 2 * 60 * 60 * 1000 })
  assert.deepEqual(
    items.map((item) => [item.uid, item.summary]),
    [
      ['evt-1', '团队周会, 会议室 A'],
      ['evt-5', '折行摘要续行'],
    ],
  )
  const first = items[0]
  assert.equal(first.start, Date.UTC(2026, 0, 1, 9, 0, 0))
  assert.equal(first.end, Date.UTC(2026, 0, 1, 10, 0, 0))
  assert.equal(first.allDay, false)
})

test('ICS 解析：没有 DTEND 时按默认时长补全', () => {
  const now = Date.UTC(2026, 0, 1, 8, 0, 0)
  const timed = parseIcs('BEGIN:VEVENT\nUID:a\nDTSTART:20260101T090000Z\nEND:VEVENT', { now })
  assert.equal(timed[0].end - timed[0].start, 60 * 60 * 1000)
  const allDay = parseIcs('BEGIN:VEVENT\nUID:b\nDTSTART;VALUE=DATE:20260101\nEND:VEVENT', { now })
  assert.equal(allDay[0].end - allDay[0].start, 24 * 60 * 60 * 1000)
  assert.equal(allDay[0].allDay, true)
})

test('ICS 日期：UTC、浮动本地时间、全天、TZID 与非法时区', () => {
  assert.deepEqual(parseIcsDate('20260101T090000Z'), { at: Date.UTC(2026, 0, 1, 9), allDay: false })
  assert.deepEqual(parseIcsDate('20260101T090000'), { at: new Date(2026, 0, 1, 9).getTime(), allDay: false })
  assert.deepEqual(parseIcsDate('20260101'), { at: Date.UTC(2026, 0, 1), allDay: true })
  // TZID 用 Intl 时区数据换算成 UTC：上海全年 +8。
  assert.deepEqual(parseIcsDate('20260101T090000', 'DTSTART;TZID=Asia/Shanghai'), { at: Date.UTC(2026, 0, 1, 1), allDay: false })
  // 纽约冬令时 -5、夏令时 -4。
  assert.deepEqual(parseIcsDate('20260101T090000', 'DTSTART;TZID=America/New_York'), { at: Date.UTC(2026, 0, 1, 14), allDay: false })
  assert.deepEqual(parseIcsDate('20260701T090000', 'DTSTART;TZID=America/New_York'), { at: Date.UTC(2026, 6, 1, 13), allDay: false })
  assert.equal(parseIcsDate('20260101T090000', 'DTSTART;TZID=Not/AZone'), null)
  assert.equal(parseIcsDate('not-a-date'), null)
})

test('ICS 解析：非日历文本返回空列表', () => {
  assert.deepEqual(parseIcs(''), [])
  assert.deepEqual(parseIcs('hello world'), [])
})

test('ICS 解析：DURATION 作为结束时间，已取消的事件被跳过', () => {
  const now = Date.UTC(2026, 0, 1, 8, 0, 0)
  const feed = [
    'BEGIN:VEVENT',
    'UID:d1',
    'DTSTART:20260101T090000Z',
    'DURATION:PT1H30M',
    'SUMMARY:带时长',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:d2',
    'DTSTART:20260101T090000Z',
    'STATUS:CANCELLED',
    'SUMMARY:已取消',
    'END:VEVENT',
    '',
  ].join('\n')
  const items = parseIcs(feed, { now })
  assert.equal(items.length, 1)
  assert.equal(items[0].uid, 'd1')
  assert.equal(items[0].end - items[0].start, 90 * 60 * 1000)
  assert.equal(parseIcsDuration('P1DT12H'), 36 * 60 * 60 * 1000)
  assert.equal(parseIcsDuration('PT30M'), 30 * 60 * 1000)
  assert.equal(parseIcsDuration('P'), null)
  assert.equal(parseIcsDuration('nonsense'), null)
})

test('日历轮询：投递一次后按 UID+开始时间去重，重启后仍然去重', async () => {
  const settings = new Map()
  const eventStore = { getSetting: (key) => settings.get(key) ?? null, setSetting: (key, value) => settings.set(key, value) }
  const feed = 'BEGIN:VEVENT\nUID:e1\nDTSTART:20260101T090000Z\nSUMMARY:会议\nEND:VEVENT'
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => feed })
  const ingested = []
  const now = () => Date.UTC(2026, 0, 1, 8, 0, 0)
  const poller = createCalendarPoller({
    url: 'https://example.test/cal.ics',
    fetchImpl,
    eventStore,
    ingest: async (item) => {
      ingested.push(item)
      return { accepted: true }
    },
    now,
  })
  assert.deepEqual(await poller.tick(), { ok: true, events: 1, ingested: 1 })
  assert.equal(poller.lastResult().ok, true)
  assert.equal(poller.lastResult().ingested, 1)
  assert.deepEqual(await poller.tick(), { ok: true, events: 1, ingested: 0 })

  // 新实例（模拟重启）共享同一设置存储，也不会重复投递。
  const restarted = createCalendarPoller({
    url: 'https://example.test/cal.ics',
    fetchImpl,
    eventStore,
    ingest: async (item) => {
      ingested.push(item)
    },
    now,
  })
  assert.equal((await restarted.tick()).ingested, 0)
  assert.equal(ingested.length, 1)

  // 拉取失败不标记已投递，下一次还能重试。
  const failing = createCalendarPoller({
    url: 'https://example.test/cal.ics',
    fetchImpl: async () => ({ ok: false, status: 500 }),
    eventStore,
    ingest: async () => ({ accepted: true }),
    now,
  })
  assert.deepEqual(await failing.tick(), { ok: false, error: 'calendar-http-500' })

  poller.start()
  poller.start()
  poller.stop()
  poller.stop()
})

test('日历轮询：进行中的拉取会挡住下一次 tick，超时后释放', async () => {
  const settings = new Map()
  const eventStore = { getSetting: (key) => settings.get(key) ?? null, setSetting: (key, value) => settings.set(key, value) }
  let release
  const hanging = new Promise((resolve) => {
    release = resolve
  })
  const fetchImpl = async (url, options) => {
    assert.ok(options.signal instanceof AbortSignal)
    await hanging
    return { ok: true, status: 200, text: async () => '' }
  }
  const poller = createCalendarPoller({ url: 'https://example.test/cal.ics', fetchImpl, eventStore, ingest: async () => ({}) })
  const firstTick = poller.tick()
  assert.deepEqual(await poller.tick(), { ok: false, skipped: 'busy' })
  assert.equal(poller.isRunning(), true)
  release()
  assert.deepEqual(await firstTick, { ok: true, events: 0, ingested: 0 })
  assert.equal(poller.isRunning(), false)

  // 请求一直不返回时，超时信号会让 fetch 自己失败，tick 不会永远卡住。
  const timingOut = createCalendarPoller({
    url: 'https://example.test/cal.ics',
    timeoutMs: 20,
    fetchImpl: (url, options) =>
      new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'TimeoutError'
          reject(error)
        })
      }),
    eventStore,
    ingest: async () => ({}),
  })
  assert.deepEqual(await timingOut.tick(), { ok: false, error: 'calendar-fetch-failed' })
  assert.equal(timingOut.isRunning(), false)
})

test('ingestExternal 与 webhook 共用持久化、幂等与规则路径', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dmb-pa-calendar-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  try {
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      notify: async () => {},
      log: () => {},
      extraHealth: () => ({ calendar: { ok: true, ingested: 0 } }),
    })
    assert.equal(agent.health().calendar.ok, true)
    const saved = await agent.upsertRule({
      id: 'rule-calendar',
      name: '日历提醒',
      trigger: { event: 'webhook' },
      conditions: { match: { kind: 'calendar' } },
      action: { type: 'notify', title: '日历' },
    })
    assert.equal(saved.ok, true)

    const first = await agent.ingestExternal({
      sourceId: 'calendar',
      eventId: 'evt-1@1000',
      kind: 'calendar',
      occurredAt: 1000,
      payload: { uid: 'evt-1', start: 1000, summary: '会议' },
    })
    assert.equal(first.accepted, true)
    assert.equal(first.decisions.length, 1)
    assert.equal(eventStore.listEvents({ limit: 1 }).length, 1)
    const stored = eventStore.listEvents({ limit: 1 })[0]
    assert.equal(stored.payload.kind, 'calendar')

    const second = await agent.ingestExternal({ sourceId: 'calendar', eventId: 'evt-1@1000', kind: 'calendar' })
    assert.equal(second.duplicate, true)
    assert.equal(second.decisions.length, 0)

    assert.deepEqual(await agent.ingestExternal({ kind: 'calendar' }), { accepted: false, reason: 'event-id-required' })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('ICS 重复规则：DAILY/WEEKLY BYDAY/MONTHLY、COUNT、UNTIL 与 EXDATE', () => {
  const DAY = 24 * 60 * 60 * 1000
  const ics = (lines) => lines.join('\n')
  const starts = (items) => items.map((item) => item.start)

  const daily = parseIcs(ics(['BEGIN:VEVENT', 'UID:d1', 'DTSTART:20260105T090000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'END:VEVENT']), {
    now: Date.UTC(2026, 0, 4),
    horizonMs: 10 * DAY,
  })
  assert.deepEqual(starts(daily), [Date.UTC(2026, 0, 5, 9), Date.UTC(2026, 0, 6, 9), Date.UTC(2026, 0, 7, 9)])

  const weekly = parseIcs(
    ics(['BEGIN:VEVENT', 'UID:w1', 'DTSTART:20260105T100000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=4', 'END:VEVENT']),
    { now: Date.UTC(2026, 0, 4), horizonMs: 30 * DAY },
  )
  assert.deepEqual(starts(weekly), [Date.UTC(2026, 0, 5, 10), Date.UTC(2026, 0, 7, 10), Date.UTC(2026, 0, 9, 10), Date.UTC(2026, 0, 12, 10)])

  // 每月 31 日：二月、四月等短月跳过。
  const monthly = parseIcs(
    ics(['BEGIN:VEVENT', 'UID:m1', 'DTSTART:20260131T080000Z', 'RRULE:FREQ=MONTHLY;COUNT=3', 'END:VEVENT']),
    { now: Date.UTC(2026, 0, 1), horizonMs: 200 * DAY },
  )
  assert.deepEqual(starts(monthly), [Date.UTC(2026, 0, 31, 8), Date.UTC(2026, 2, 31, 8), Date.UTC(2026, 4, 31, 8)])

  const until = parseIcs(ics(['BEGIN:VEVENT', 'UID:u1', 'DTSTART:20260105T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20260106T090000Z', 'END:VEVENT']), {
    now: Date.UTC(2026, 0, 4),
    horizonMs: 10 * DAY,
  })
  assert.deepEqual(starts(until), [Date.UTC(2026, 0, 5, 9), Date.UTC(2026, 0, 6, 9)])

  const exdate = parseIcs(
    ics(['BEGIN:VEVENT', 'UID:e1', 'DTSTART:20260105T090000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20260106T090000Z', 'END:VEVENT']),
    { now: Date.UTC(2026, 0, 4), horizonMs: 10 * DAY },
  )
  assert.deepEqual(starts(exdate), [Date.UTC(2026, 0, 5, 9), Date.UTC(2026, 0, 7, 9)])
})

test('ICS 重复规则：跨夏令时保持同一本地时刻', () => {
  const DAY = 24 * 60 * 60 * 1000
  const items = parseIcs(
    ['BEGIN:VEVENT', 'UID:dst', 'DTSTART;TZID=America/New_York:20261030T090000', 'RRULE:FREQ=DAILY;COUNT=4', 'END:VEVENT'].join('\n'),
    { now: Date.UTC(2026, 9, 29), horizonMs: 7 * DAY },
  )
  // 纽约 11 月 1 日结束夏令时：之前 -4，之后 -5。
  assert.deepEqual(items.map((item) => item.start), [
    Date.UTC(2026, 9, 30, 13),
    Date.UTC(2026, 9, 31, 13),
    Date.UTC(2026, 10, 1, 14),
    Date.UTC(2026, 10, 2, 14),
  ])
})

test('ICS 重复规则：不支持的频率按单次事件处理', () => {
  const DAY = 24 * 60 * 60 * 1000
  const items = parseIcs('BEGIN:VEVENT\nUID:y1\nDTSTART:20260105T090000Z\nRRULE:FREQ=YEARLY\nEND:VEVENT', {
    now: Date.UTC(2026, 0, 4),
    horizonMs: 10 * DAY,
  })
  assert.equal(items.length, 1)
})

test('ICS 重复规则：RECURRENCE-ID 改期与取消覆盖原实例', () => {
  const DAY = 24 * 60 * 60 * 1000
  const lines = (extra) => [
    'BEGIN:VEVENT',
    'UID:r1',
    'DTSTART:20260105T090000Z',
    'DTEND:20260105T100000Z',
    'SUMMARY:晨会',
    'RRULE:FREQ=DAILY;COUNT=3',
    'END:VEVENT',
    ...extra,
  ]
  const moved = parseIcs(
    lines(['BEGIN:VEVENT', 'UID:r1', 'RECURRENCE-ID:20260106T090000Z', 'DTSTART:20260106T150000Z', 'SUMMARY:晨会（改期）', 'END:VEVENT']).join('\n'),
    { now: Date.UTC(2026, 0, 4), horizonMs: 10 * DAY },
  )
  assert.deepEqual(
    moved.map((item) => [item.start, item.summary]),
    [
      [Date.UTC(2026, 0, 5, 9), '晨会'],
      [Date.UTC(2026, 0, 7, 9), '晨会'],
      [Date.UTC(2026, 0, 6, 15), '晨会（改期）'],
    ].sort((a, b) => a[0] - b[0]),
  )

  const cancelled = parseIcs(
    lines(['BEGIN:VEVENT', 'UID:r1', 'RECURRENCE-ID:20260106T090000Z', 'DTSTART:20260106T090000Z', 'STATUS:CANCELLED', 'END:VEVENT']).join('\n'),
    { now: Date.UTC(2026, 0, 4), horizonMs: 10 * DAY },
  )
  assert.deepEqual(cancelled.map((item) => item.start), [Date.UTC(2026, 0, 5, 9), Date.UTC(2026, 0, 7, 9)])
})

test('日历轮询：过期投递标记会被清理，其他设置不受影响', async () => {
  const DAY = 24 * 60 * 60 * 1000
  const now = Date.UTC(2026, 0, 20)
  const oldKey = `calendar:old:${now - 8 * DAY}`
  const recentKey = `calendar:recent:${now - 60 * 60 * 1000}`
  const settings = new Map([
    [oldKey, '1'],
    [recentKey, '1'],
    ['schedule:r1', '2026-01-20T10:00:00.000Z'],
  ])
  const eventStore = {
    getSetting: (key) => settings.get(key) ?? null,
    setSetting: (key, value) => settings.set(key, value),
    listSettings: () => [...settings].map(([key, value]) => ({ key, value })),
    deleteSetting: (key) => settings.delete(key),
  }
  const poller = createCalendarPoller({
    url: 'https://example.test/cal.ics',
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '' }),
    eventStore,
    ingest: async () => ({ accepted: true }),
    now: () => now,
  })
  assert.deepEqual(await poller.tick(), { ok: true, events: 0, ingested: 0 })
  assert.equal(settings.has(oldKey), false)
  assert.equal(settings.has(recentKey), true)
  assert.equal(settings.has('schedule:r1'), true)
})

test('ICS 解析：LOCATION 反转义并截断', () => {
  const long = 'A'.repeat(200)
  const items = parseIcs(
    `BEGIN:VEVENT\nUID:loc\nDTSTART:20260101T090000Z\nLOCATION:Room 1\\, Building 2\nEND:VEVENT\nBEGIN:VEVENT\nUID:loc2\nDTSTART:20260101T090000Z\nLOCATION:${long}\nEND:VEVENT`,
    { now: Date.UTC(2026, 0, 1) },
  )
  assert.equal(items[0].location, 'Room 1, Building 2')
  assert.equal(items[1].location.length, 120)
})

test('日历轮询：start/stop 管理定时拉取', async () => {
  let fetches = 0
  const poller = createCalendarPoller({
    url: 'https://calendar.example/feed.ics',
    ingest: async () => ({ accepted: true }),
    fetchImpl: async () => {
      fetches += 1
      return { ok: true, text: async () => 'BEGIN:VCALENDAR\nEND:VCALENDAR' }
    },
    intervalMs: 10,
  })
  poller.start()
  poller.start()
  await new Promise((resolve) => setTimeout(resolve, 40))
  poller.stop()
  const after = fetches
  assert.ok(after >= 1)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(fetches, after)
})

test('ICS 重复规则：浮动时间（无时区）按本地时间展开', () => {
  const items = parseIcs('BEGIN:VEVENT\nUID:float\nDTSTART:20260101T090000\nRRULE:FREQ=DAILY;COUNT=2\nEND:VEVENT', {
    now: Date.UTC(2026, 0, 1),
    horizonMs: 5 * 24 * 60 * 60 * 1000,
  })
  assert.equal(items.length, 2)
  assert.equal(items[0].start, new Date(2026, 0, 1, 9).getTime())
  assert.equal(items[1].start, new Date(2026, 0, 2, 9).getTime())
})
