// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 持久调度器（PRD M4，里程碑 4）：把 schedule 触发规则变成定时事件。
 *
 * 设计要点：
 * - 每条规则的下一次触发时间持久化在事件库 settings 里，重启不重发、不丢发；
 * - 停机期间错过的触发：skip 规则（默认）只在宽限窗口内补，超窗直接跳到下一次；
 *   catch-up 规则补发错过点，但每 tick 至多 MAX_CATCH_UP_PER_TICK 个，不做补发风暴；
 * - 调度只合成事件信封走同一条规则管道，不直接调用模型或动作。
 */

export const SCHEDULE_EVENT = 'schedule'
const DEFAULT_GRACE_MS = 5 * 60 * 1000
const MAX_CATCH_UP_PER_TICK = 5

/** 计算下一次触发时刻（毫秒时间戳）。 */
export function nextOccurrence(schedule, from) {
  if (schedule === null || typeof schedule !== 'object') return from
  if (Number.isFinite(schedule.everyMs)) return from + Math.max(60_000, Math.floor(schedule.everyMs))
  if (typeof schedule.at === 'string' && /^\d{2}:\d{2}$/.test(schedule.at)) {
    const [hour, minute] = schedule.at.split(':').map(Number)
    const date = new Date(from)
    const candidate = new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute, 0, 0)
    if (candidate.getTime() <= from) {
      // 按日历日重新构造，而不是在原对象上 setDate：夏令时拨快当天
      // 02:30 会被归一化成 03:30，继续沿用会让之后每天都漂移一小时。
      return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, hour, minute, 0, 0).getTime()
    }
    return candidate.getTime()
  }
  return from
}

/**
 * @param {object} options
 * @param {object} options.rulesStore 需提供 listEnabled()
 * @param {(env: object) => Promise<unknown>} options.handleEnvelope 规则管道入口
 * @param {object} [options.eventStore] 需提供 getSetting/setSetting；缺省用内存
 * @param {() => number} [options.now]
 * @param {number} [options.tickMs]
 * @param {number} [options.graceMs] 停机后允许补发的最大延迟
 */
export function createScheduler({
  rulesStore,
  handleEnvelope,
  eventStore = null,
  now = Date.now,
  tickMs = 30_000,
  graceMs = DEFAULT_GRACE_MS,
  log = () => {},
} = {}) {
  if (!rulesStore || typeof handleEnvelope !== 'function') {
    throw Object.assign(new Error('createScheduler requires rulesStore and handleEnvelope'), { code: 'invalid-scheduler' })
  }
  const memory = new Map()
  const getNext = (key) => {
    const value = eventStore?.getSetting?.(key) ?? memory.get(key)
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  const setNext = (key, value) => {
    if (eventStore?.setSetting) eventStore.setSetting(key, String(value))
    else memory.set(key, String(value))
  }

  let timer = null
  let running = false

  const tick = async () => {
    if (running) return []
    running = true
    const fired = []
    try {
      const at = now()
      const seen = new Set()
      for (const rule of await rulesStore.listEnabled()) {
        if (rule.trigger?.event !== SCHEDULE_EVENT) continue
        const key = `schedule:${rule.id}`
        seen.add(key)
        let next = getNext(key)
        if (next === null) {
          next = nextOccurrence(rule.trigger.schedule, at)
          setNext(key, next)
          continue
        }
        if (next <= at && at - next > graceMs && rule.trigger.schedule?.missPolicy !== 'catch-up') {
          // 停机太久：skip 策略直接跳到 now 之后的下一次，不补发，避免风暴。
          let skipped = next
          while (skipped <= at) skipped = nextOccurrence(rule.trigger.schedule, skipped)
          next = skipped
        } else {
          let guard = 0
          while (next <= at && guard < MAX_CATCH_UP_PER_TICK) {
            guard += 1
            const occurrence = next
            next = nextOccurrence(rule.trigger.schedule, occurrence)
            try {
              await handleEnvelope({
                event: SCHEDULE_EVENT,
                ts: occurrence,
                dedupeKey: `schedule|${rule.id}|${occurrence}`,
                payload: { ruleId: rule.id, scheduledAt: occurrence },
              })
              fired.push({ ruleId: rule.id, scheduledAt: occurrence })
            } catch (error) {
              log(`scheduler: rule ${rule.id} failed: ${error?.message ?? error}`)
            }
          }
        }
        setNext(key, next)
      }
      // 规则被删除或改成非调度触发后，清理遗留的下一次触发时间。
      if (eventStore?.listSettings && eventStore?.deleteSetting) {
        for (const { key } of eventStore.listSettings()) {
          if (key.startsWith('schedule:') && !seen.has(key)) eventStore.deleteSetting(key)
        }
      } else {
        for (const key of [...memory.keys()]) {
          if (key.startsWith('schedule:') && !seen.has(key)) memory.delete(key)
        }
      }
    } finally {
      running = false
    }
    return fired
  }

  return {
    tick,
    /** 当前登记的下一次触发时间，按时间升序；用于健康摘要与管理台。 */
    list() {
      const entries = []
      const settings = eventStore?.listSettings?.() ?? [...memory.entries()].map(([key, value]) => ({ key, value }))
      for (const { key, value } of settings) {
        if (!key.startsWith('schedule:')) continue
        const nextAt = Number(value)
        if (!Number.isFinite(nextAt) || nextAt <= 0) continue
        entries.push({ ruleId: key.slice('schedule:'.length), nextAt })
      }
      return entries.sort((a, b) => a.nextAt - b.nextAt)
    },
    start() {
      if (timer) return
      timer = setInterval(() => {
        tick().catch((error) => log(`scheduler: tick failed: ${error?.message ?? error}`))
      }, tickMs)
      timer.unref?.()
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
  }
}
