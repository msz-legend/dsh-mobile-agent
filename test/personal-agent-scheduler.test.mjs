// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 持久调度器：下一次触发时间落库、重启不重发、停机补发有宽限。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

import { createScheduler, nextOccurrence } from '../lib/personal-agent/scheduler.js'

test('nextOccurrence：间隔与每日时刻', () => {
  assert.equal(nextOccurrence({ everyMs: 60_000 }, 1_000), 61_000)
  const from = new Date(2026, 11, 23, 22, 0, 0).getTime()
  const next = new Date(nextOccurrence({ at: '08:30' }, from))
  assert.equal(next.getDate(), 24)
  assert.equal(next.getHours(), 8)
  assert.equal(next.getMinutes(), 30)
  // 当天还没到点：就是今天。
  const morning = new Date(2026, 11, 23, 7, 0, 0).getTime()
  assert.equal(new Date(nextOccurrence({ at: '08:30' }, morning)).getDate(), 23)
})

const harness = () => {
  const settings = new Map()
  const rules = [{ id: 'r1', enabled: true, trigger: { event: 'schedule', schedule: { everyMs: 60_000 } } }]
  const fired = []
  let clock = 1_000_000
  const build = () =>
    createScheduler({
      rulesStore: { listEnabled: async () => rules },
      handleEnvelope: async (env) => fired.push(env),
      eventStore: {
        getSetting: (key) => settings.get(key) ?? null,
        setSetting: (key, value) => settings.set(key, value),
        listSettings: () => [...settings.entries()].map(([key, value]) => ({ key, value })),
        deleteSetting: (key) => settings.delete(key),
      },
      now: () => clock,
    })
  return { build, fired, settings, advance: (ms) => (clock += ms) }
}

test('规则删除后清理遗留的调度状态', async () => {
  const { build, settings } = harness()
  await build().tick()
  assert.ok(settings.has('schedule:r1'), '当前规则的下一次触发时间已登记')
  settings.set('schedule:gone', '123')
  await build().tick()
  assert.equal(settings.has('schedule:gone'), false, '已删除规则的遗留状态被清理')
  assert.ok(settings.has('schedule:r1'))
})

test('首次 tick 只登记，到期后触发一次并持久化下一次时间', async () => {
  const { build, fired, advance } = harness()
  const scheduler = build()
  assert.deepEqual(await scheduler.tick(), [])
  assert.equal(fired.length, 0)
  advance(60_000)
  const result = await scheduler.tick()
  assert.equal(result.length, 1)
  assert.equal(fired[0].event, 'schedule')
  assert.equal(fired[0].payload.ruleId, 'r1')
  assert.equal(fired[0].payload.scheduledAt, 1_060_000)
})

test('重启后不重复触发同一时刻', async () => {
  const { build, fired, advance } = harness()
  await build().tick()
  advance(60_000)
  assert.equal((await build().tick()).length, 1)
  // 模拟重启：新实例读同一份持久化状态。
  assert.equal((await build().tick()).length, 0)
  assert.equal(fired.length, 1)
})

test('停机太久只跳过，不补发风暴', async () => {
  const { build, fired, advance } = harness()
  await build().tick()
  advance(3 * 60 * 60 * 1000)
  const result = await build().tick()
  assert.equal(result.length, 0)
  assert.equal(fired.length, 0)
  // 下一次到期仍会正常触发。
  advance(60_000)
  assert.equal((await build().tick()).length, 1)
})

test('catch-up 策略：停机后错过的点补发（每 tick 封顶）', async () => {
  const clock = { now: 1_000_000 }
  const rules = [{ id: 'r-cu', enabled: true, trigger: { event: 'schedule', schedule: { everyMs: 60_000, missPolicy: 'catch-up' } } }]
  const fired = []
  const scheduler = createScheduler({
    rulesStore: { listEnabled: async () => rules },
    handleEnvelope: async (env) => fired.push(env),
    eventStore: null,
    now: () => clock.now,
  })
  await scheduler.tick()
  assert.equal(fired.length, 0)
  // 停机 3 小时：180 个错过点，本 tick 补发上限 5 个。
  clock.now += 3 * 60 * 60 * 1000
  const first = await scheduler.tick()
  assert.equal(first.length, 5)
  assert.deepEqual(first.map((item) => item.ruleId), ['r-cu', 'r-cu', 'r-cu', 'r-cu', 'r-cu'])
  assert.equal(fired.length, 5)
  const stamps = fired.map((env) => env.payload.scheduledAt)
  assert.ok(stamps.every((value, index) => index === 0 || value > stamps[index - 1]), '错过点按时间顺序补发')
  // 下一 tick 继续补，最终收敛到 now 之后的下一次。
  clock.now += 60_000
  const second = await scheduler.tick()
  assert.ok(second.length >= 1)
})

test('list()：返回按时间升序的已登记调度，过滤非法值', async () => {
  const { build, settings } = harness()
  const scheduler = build()
  await scheduler.tick()
  settings.set('schedule:r2', '999')
  settings.set('schedule:bad', 'not-a-number')
  assert.deepEqual(scheduler.list(), [
    { ruleId: 'r2', nextAt: 999 },
    { ruleId: 'r1', nextAt: 1_060_000 },
  ])
})

test('nextOccurrence：非法输入原样返回', () => {
  assert.equal(nextOccurrence(null, 5), 5)
  assert.equal(nextOccurrence({}, 5), 5)
  assert.equal(nextOccurrence({ at: '8:30' }, 5), 5)
  assert.equal(nextOccurrence({ at: 'noon' }, 5), 5)
})

test('createScheduler 需要规则库与处理函数', () => {
  assert.throws(() => createScheduler({}), (error) => error.code === 'invalid-scheduler')
})

test('内存模式：无事件库时用内存登记并清理，start/stop 管理定时器', async () => {
  const fired = []
  let clock = 1_000_000
  const rules = [{ id: 'r1', trigger: { event: 'schedule', schedule: { everyMs: 60_000 } } }]
  const scheduler = createScheduler({
    rulesStore: { listEnabled: async () => rules },
    handleEnvelope: async (env) => fired.push(env),
    now: () => clock,
    tickMs: 10,
  })
  await scheduler.tick()
  assert.deepEqual(scheduler.list(), [{ ruleId: 'r1', nextAt: 1_060_000 }])
  clock += 60_000
  assert.equal((await scheduler.tick()).length, 1)
  assert.equal(fired.length, 1)
  // 规则消失后内存里的调度状态也被清理。
  rules.length = 0
  await scheduler.tick()
  assert.deepEqual(scheduler.list(), [])
  scheduler.start()
  scheduler.start()
  await new Promise((resolve) => setTimeout(resolve, 30))
  scheduler.stop()
  scheduler.stop()
})

test('处理器抛错只记日志，不影响其他规则', async () => {
  const lines = []
  const settings = new Map()
  const rules = [
    { id: 'bad', trigger: { event: 'schedule', schedule: { everyMs: 60_000 } } },
    { id: 'good', trigger: { event: 'schedule', schedule: { everyMs: 60_000 } } },
  ]
  let clock = 1_000_000
  const fired = []
  const scheduler = createScheduler({
    rulesStore: { listEnabled: async () => rules },
    handleEnvelope: async (env) => {
      if (env.payload.ruleId === 'bad') throw new Error('boom')
      fired.push(env)
    },
    eventStore: {
      getSetting: (key) => settings.get(key) ?? null,
      setSetting: (key, value) => settings.set(key, value),
      listSettings: () => [...settings.entries()].map(([key, value]) => ({ key, value })),
      deleteSetting: (key) => settings.delete(key),
    },
    now: () => clock,
    log: (line) => lines.push(line),
  })
  await scheduler.tick()
  clock += 60_000
  const result = await scheduler.tick()
  assert.equal(result.length, 1)
  assert.equal(fired.length, 1)
  assert.ok(lines.some((line) => line.includes('rule bad failed')))
})


test('nextOccurrence：夏令时切换日按本地墙上时间推进', (t) => {
  const schedulerUrl = new URL('../lib/personal-agent/scheduler.js', import.meta.url).href
  const script = `
    const { nextOccurrence } = await import(${JSON.stringify(schedulerUrl)})
    const dst = new Date(2026, 6, 1).getTimezoneOffset() === 240
    const fallFrom = new Date(2026, 9, 31, 12, 0, 0).getTime()
    const fallA = nextOccurrence({ at: '02:30' }, fallFrom)
    const fallB = nextOccurrence({ at: '02:30' }, fallA)
    const springFrom = new Date(2026, 2, 7, 12, 0, 0).getTime()
    const springB = nextOccurrence({ at: '02:30' }, nextOccurrence({ at: '02:30' }, springFrom))
    const fmt = (ms) => { const d = new Date(ms); return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + d.getHours() + ':' + String(d.getMinutes()).padStart(2, '0') }
    console.log(JSON.stringify({ dst, fall: (fallB - fallA) / 3_600_000, fallNext: fmt(fallB), springNext: fmt(springB) }))
  `
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'America/New_York' },
    encoding: 'utf8',
  })
  const result = JSON.parse(output)
  if (!result.dst) {
    t.skip('运行时未应用 TZ，无法验证夏令时')
    return
  }
  // 每天仍停在本地 02:30；回拨日的间隔是 24 或 25 小时，取决于歧义时刻取哪一次。
  assert.equal(result.fallNext, '11-2 2:30')
  assert.equal(result.springNext, '3-9 2:30')
  assert.ok([24, 25].includes(result.fall))
})
