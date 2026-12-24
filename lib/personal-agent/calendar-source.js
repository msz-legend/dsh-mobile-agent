/**
 * 日历连接器的事件解析：把 iCalendar（ICS）文本转成可投递的日历条目。
 * 只解析 VEVENT 里与触发相关的最小字段；重复规则支持 FREQ=DAILY/WEEKLY/MONTHLY
 * 的常见子集（INTERVAL、COUNT、UNTIL、BYDAY、EXDATE），更复杂的规则按单次事件处理。
 */

const DAY_MS = 24 * 60 * 60 * 1000
const DELIVERED_MARKER_RETENTION_MS = 7 * DAY_MS
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const MAX_OCCURRENCES = 50
const MAX_ITERATIONS = 5000

const unfold = (text) => String(text).replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '')

const unescapeText = (value) =>
  value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim()

/**
 * 某个 UTC 时刻在指定时区的偏移（毫秒）。用 Intl 的时区数据，不引入依赖。
 */
function zoneOffsetMs(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const read = (type) => Number(parts.find((part) => part.type === type)?.value)
  const asIfUtc = Date.UTC(read('year'), read('month') - 1, read('day'), read('hour'), read('minute'), read('second'))
  return asIfUtc - utcMs
}

/**
 * 把某个时区的墙上时间换算成 UTC 毫秒。偏移随夏令时变化，所以先猜测再按偏移校正两次。
 * 时区名非法时返回 null。
 */
function zonedWallTimeToUtc(year, month, day, hour, minute, second, timeZone) {
  try {
    const wall = Date.UTC(year, month - 1, day, hour, minute, second)
    let guess = wall
    for (let i = 0; i < 2; i += 1) guess = wall - zoneOffsetMs(guess, timeZone)
    return guess
  } catch {
    return null
  }
}

/**
 * 解析 DTSTART/DTEND 的值。
 * 支持 UTC（结尾 Z）、带 TZID 的墙上时间、浮动本地时间（无时区、按本机时区）和全天日期（VALUE=DATE）。
 * TZID 无法识别时返回 null，宁可跳过也不猜。
 */
export function parseIcsDate(value, params = '') {
  const text = String(value ?? '').trim()
  if (/^\d{8}$/.test(text)) {
    const year = Number(text.slice(0, 4))
    const month = Number(text.slice(4, 6))
    const day = Number(text.slice(6, 8))
    return { at: Date.UTC(year, month - 1, day), allDay: true }
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(text)
  if (match === null) return null
  const [, year, month, day, hour, minute, second, utc] = match
  const parts = [Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)]
  if (utc === 'Z') return { at: Date.UTC(...parts), allDay: false }
  const tzid = /(?:^|;)TZID=(?:"([^"]+)"|([^;:]+))/i.exec(params)
  if (tzid !== null) {
    const zone = (tzid[1] ?? tzid[2] ?? '').trim()
    const at = zonedWallTimeToUtc(Number(year), Number(month), Number(day), Number(hour), Number(minute), Number(second), zone)
    return at === null ? null : { at, allDay: false }
  }
  return { at: new Date(...parts).getTime(), allDay: false }
}

/** 解析 ISO 8601 时长（DURATION），非法或空返回 null。 */
export function parseIcsDuration(value) {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(value ?? '').trim())
  if (match === null) return null
  const [, sign, weeks, days, hours, minutes, seconds] = match
  if ([weeks, days, hours, minutes, seconds].every((part) => part === undefined)) return null
  const ms =
    ((Number(weeks ?? 0) * 7 + Number(days ?? 0)) * 24 + Number(hours ?? 0)) * 3600000 +
    Number(minutes ?? 0) * 60000 +
    Number(seconds ?? 0) * 1000
  return sign === '-' ? -ms : ms
}

/**
 * 解析 RRULE。只支持 DAILY / WEEKLY / MONTHLY；其他频率返回 { unsupported: true }，
 * 调用方按单次事件处理。BYDAY 只在 WEEKLY 下有明确语义。
 */
export function parseRrule(value) {
  const text = String(value ?? '').trim().toUpperCase()
  if (text === '') return null
  const parts = {}
  for (const chunk of text.split(';')) {
    const index = chunk.indexOf('=')
    if (index <= 0) continue
    parts[chunk.slice(0, index)] = chunk.slice(index + 1)
  }
  const freq = parts.FREQ ?? null
  if (!['DAILY', 'WEEKLY', 'MONTHLY'].includes(freq)) return { freq, unsupported: true }
  const interval = Math.max(1, Math.floor(Number(parts.INTERVAL ?? 1)) || 1)
  const count = parts.COUNT === undefined ? null : Math.max(0, Math.floor(Number(parts.COUNT)) || 0)
  const until = parts.UNTIL === undefined ? null : (parseIcsDate(parts.UNTIL)?.at ?? null)
  const byDay =
    parts.BYDAY === undefined
      ? null
      : [...new Set(parts.BYDAY.split(',').map((day) => WEEKDAYS.indexOf(day.trim().slice(-2))).filter((day) => day >= 0))].sort(
          (a, b) => a - b,
        )
  return { freq, interval, count, until, byDay: byDay !== null && byDay.length > 0 ? byDay : null }
}

/** 从 DTSTART 原始值取出墙上时间字段（不换算时区）。 */
function parseWall(value) {
  const text = String(value ?? '').trim()
  if (/^\d{8}$/.test(text)) {
    return { y: Number(text.slice(0, 4)), m: Number(text.slice(4, 6)), d: Number(text.slice(6, 8)), h: 0, mi: 0, s: 0 }
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/.exec(text)
  if (match === null) return null
  return { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]), h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]) }
}

/**
 * 按重复规则逐个产出墙上时间（年月日时分秒），顺序严格递增。
 * 生成器是无限的，调用方负责按 COUNT、UNTIL、窗口和迭代上限停止。
 */
function* occurrenceWalls(start, rule) {
  const { y, m, d, h, mi, s } = start
  const base = Date.UTC(y, m - 1, d)
  if (rule.freq === 'DAILY') {
    for (let k = 0; ; k += 1) {
      const cursor = new Date(base + k * rule.interval * DAY_MS)
      yield { y: cursor.getUTCFullYear(), m: cursor.getUTCMonth() + 1, d: cursor.getUTCDate(), h, mi, s }
    }
  }
  if (rule.freq === 'WEEKLY') {
    const days = rule.byDay ?? [new Date(base).getUTCDay()]
    const weekStart = base - new Date(base).getUTCDay() * DAY_MS
    for (let k = 0; ; k += 1) {
      const week = new Date(weekStart + k * rule.interval * 7 * DAY_MS)
      for (const day of days) {
        const cursor = new Date(Date.UTC(week.getUTCFullYear(), week.getUTCMonth(), week.getUTCDate() + day))
        if (cursor.getTime() < base) continue
        yield { y: cursor.getUTCFullYear(), m: cursor.getUTCMonth() + 1, d: cursor.getUTCDate(), h, mi, s }
      }
    }
  }
  const monthIndex = y * 12 + (m - 1)
  for (let k = 0; ; k += 1) {
    const index = monthIndex + k * rule.interval
    const year = Math.floor(index / 12)
    const month = index % 12
    const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    if (d > daysInMonth) continue
    yield { y: year, m: month + 1, d, h, mi, s }
  }
}

/**
 * 解析 ICS 文本，返回窗口内的事件：已经开始或未结束（end >= now），且开始时间不晚于 now + horizonMs。
 * 结果按开始时间升序；缺少 UID 或开始时间的事件被丢弃。
 */
export function parseIcs(text, { now = Date.now(), horizonMs = DAY_MS } = {}) {
  const events = []
  let current = null
  for (const line of unfold(text).split('\n')) {
    const trimmed = line.trim()
    if (trimmed === 'BEGIN:VEVENT') {
      current = {}
      continue
    }
    if (trimmed === 'END:VEVENT') {
      if (current !== null) events.push(current)
      current = null
      continue
    }
    if (current === null) continue
    const index = line.indexOf(':')
    if (index <= 0) continue
    const head = line.slice(0, index)
    const value = line.slice(index + 1)
    const key = head.split(';')[0].toUpperCase()
    if (key === 'UID') current.uid = value.trim().slice(0, 200)
    else if (key === 'SUMMARY') current.summary = unescapeText(value).slice(0, 200)
    else if (key === 'DTSTART') {
      current.start = parseIcsDate(value, head)
      current.startRaw = { value, params: head }
    } else if (key === 'DTEND') current.end = parseIcsDate(value, head)
    else if (key === 'DURATION') current.duration = parseIcsDuration(value)
    else if (key === 'RRULE') current.rrule = value.trim()
    else if (key === 'RECURRENCE-ID') current.recurrenceId = parseIcsDate(value, head)
    else if (key === 'EXDATE') {
      for (const part of value.split(',')) {
        const at = parseIcsDate(part, head)?.at
        if (at !== undefined) current.exdates = [...(current.exdates ?? []), at]
      }
    } else if (key === 'STATUS') current.status = value.trim().toUpperCase()
    else if (key === 'LOCATION') current.location = unescapeText(value).slice(0, 120)
  }

  // RECURRENCE-ID 是对重复实例的覆盖（改期或取消），按「UID + 原实例开始时间」索引。
  const overrides = new Map()
  for (const item of events) {
    if (item.recurrenceId && typeof item.uid === 'string') overrides.set(`${item.uid}:${item.recurrenceId.at}`, item)
  }

  const out = []
  for (const item of events) {
    if (typeof item.uid !== 'string' || item.uid === '' || !item.start) continue
    // 覆盖实例单独在最后投递，避免与原实例重复。
    if (item.recurrenceId) continue
    if (item.status === 'CANCELLED') continue
    const fallback = item.start.allDay ? DAY_MS : 60 * 60 * 1000
    const duration = Number.isFinite(item.duration) && item.duration > 0 ? item.duration : fallback
    const end = item.end ? item.end.at : item.start.at + duration
    const span = item.end ? item.end.at - item.start.at : duration
    const base = {
      uid: item.uid,
      allDay: item.start.allDay === true,
      summary: item.summary ?? '',
      location: item.location ?? '',
    }
    const rule = item.rrule === undefined ? null : parseRrule(item.rrule)
    const wall = item.startRaw === undefined ? null : parseWall(item.startRaw.value)
    if (rule === null || rule.unsupported === true || wall === null) {
      if (end < now) continue
      if (item.start.at > now + horizonMs) continue
      if (overrides.has(`${item.uid}:${item.start.at}`)) continue
      out.push({ ...base, start: item.start.at, end })
      continue
    }
    // 重复事件按墙上时间展开再逐次换算成 UTC，跨夏令时仍落在同一个本地时刻。
    const raw = String(item.startRaw.value).trim()
    const tzid = /(?:^|;)TZID=(?:"([^"]+)"|([^;:]+))/i.exec(item.startRaw.params)
    const zone = tzid === null ? null : (tzid[1] ?? tzid[2] ?? '').trim()
    const kind = item.start.allDay || raw.endsWith('Z') ? 'utc' : zone === null ? 'floating' : 'zoned'
    const resolveWall = (part) => {
      if (kind === 'zoned') return zonedWallTimeToUtc(part.y, part.m, part.d, part.h, part.mi, part.s, zone)
      if (kind === 'utc') return Date.UTC(part.y, part.m - 1, part.d, part.h, part.mi, part.s)
      return new Date(part.y, part.m - 1, part.d, part.h, part.mi, part.s).getTime()
    }
    const exdates = new Set(item.exdates ?? [])
    let index = 0
    let kept = 0
    for (const part of occurrenceWalls(wall, rule)) {
      if (index >= MAX_ITERATIONS || (rule.count !== null && index >= rule.count)) break
      index += 1
      const start = resolveWall(part)
      if (start === null) break
      if (rule.until !== null && start > rule.until) break
      if (start > now + horizonMs) break
      if (exdates.has(start)) continue
      if (start + span < now) continue
      if (overrides.has(`${item.uid}:${start}`)) continue
      out.push({ ...base, start, end: start + span })
      kept += 1
      if (kept >= MAX_OCCURRENCES) break
    }
  }
  for (const item of overrides.values()) {
    if (item.status === 'CANCELLED' || !item.start) continue
    const fallback = item.start.allDay ? DAY_MS : 60 * 60 * 1000
    const duration = Number.isFinite(item.duration) && item.duration > 0 ? item.duration : fallback
    const end = item.end ? item.end.at : item.start.at + duration
    if (end < now) continue
    if (item.start.at > now + horizonMs) continue
    out.push({
      uid: item.uid,
      allDay: item.start.allDay === true,
      summary: item.summary ?? '',
      location: item.location ?? '',
      start: item.start.at,
      end,
    })
  }
  return out.sort((a, b) => a.start - b.start || a.uid.localeCompare(b.uid))
}

/**
 * 日历轮询器：定时拉取 ICS，把窗口内的新条目交给 ingest，并按 UID+开始时间记录已投递条目。
 * 记录写在事件库的设置表里，进程重启后不会重复投递同一次会议。
 */
export function createCalendarPoller({
  url,
  ingest,
  eventStore,
  fetchImpl = globalThis.fetch,
  intervalMs = 15 * 60 * 1000,
  horizonMs = DAY_MS,
  timeoutMs = 10_000,
  now = Date.now,
  log,
} = {}) {
  if (typeof url !== 'string' || url === '') throw new Error('calendar-url-required')
  if (typeof ingest !== 'function') throw new Error('calendar-ingest-required')
  let timer = null
  let running = false
  let last = null
  const keyOf = (item) => `calendar:${item.uid}:${item.start}`

  const tick = async () => {
    if (running) return { ok: false, skipped: 'busy' }
    running = true
    let result
    try {
      // 卡住的请求会一直占着 running，后续 tick 全部跳过；因此每次拉取都带超时信号。
      const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
      const response = await fetchImpl(url, { headers: { accept: 'text/calendar' }, ...(signal === undefined ? {} : { signal }) })
      if (response === null || typeof response !== 'object' || response.ok === false) {
        result = { ok: false, error: `calendar-http-${String(response?.status ?? 'error')}` }
      } else {
        const body = typeof response.text === 'function' ? await response.text() : ''
        const items = parseIcs(body, { now: now(), horizonMs })
        let ingested = 0
        for (const item of items) {
          if (eventStore?.getSetting?.(keyOf(item)) === '1') continue
          const outcome = await ingest(item)
          if (outcome !== null && typeof outcome === 'object' && outcome.accepted === false) continue
          eventStore?.setSetting?.(keyOf(item), '1')
          ingested += 1
        }
        // 已投递标记只用于防止重复投递，过期的条目长期留着会让设置表无限增长。
        const at = now()
        for (const { key } of eventStore?.listSettings?.() ?? []) {
          if (!key.startsWith('calendar:')) continue
          const start = Number(key.slice(key.lastIndexOf(':') + 1))
          if (Number.isFinite(start) && start < at - DELIVERED_MARKER_RETENTION_MS) eventStore.deleteSetting(key)
        }
        result = { ok: true, events: items.length, ingested }
      }
    } catch (error) {
      log?.warn?.(`[personal-agent] calendar poll failed: ${error instanceof Error ? error.message : String(error)}`)
      result = { ok: false, error: 'calendar-fetch-failed' }
    } finally {
      running = false
      if (result !== undefined) last = { at: now(), ...result }
    }
    return result
  }

  return {
    tick,
    start: () => {
      if (timer !== null) return
      timer = setInterval(() => {
        void tick()
      }, intervalMs)
      timer.unref?.()
    },
    stop: () => {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
    isRunning: () => running,
    lastResult: () => last,
  }
}
