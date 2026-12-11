// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Personal Agent 事件信封（MVP）。
 *
 * 设计依据：
 * - Android 官方 NotificationListenerService：服务必须在 manifest 声明
 *   BIND_NOTIFICATION_LISTENER_SERVICE 并由用户在特殊权限页授权；low-RAM/work profile 受限。
 * - Android 官方 AccessibilityService：onAccessibilityEvent 由 accessibility-service XML 的
 *   eventTypes 决定；读取窗口内容需 canRetrieveWindowContent + FLAG_RETRIEVE_INTERACTIVE_WINDOWS。
 * - Android 官方 Broadcast exceptions：API 26+ manifest 静态接收隐式广播受限，
 *   因此屏幕状态优先用 DisplayManager 动态监听，而不是 manifest receiver。
 *
 * 本模块只输出「元数据 + 哈希」：不传通知原文、不传输入框文本、不传整屏像素。
 */

import { createHash } from 'node:crypto'

export const SUPPORTED_EVENTS = new Set([
  'screen_state',
  'foreground_app',
  'notification_posted',
  'battery_state',
  'connectivity_state',
])

const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_.]{1,120}$/

const SAFE_FIELDS = {
  // locked/secure：App 侧（keyguard + FLAG_SECURE）随 screen_state 上报的布尔，
  // 供 PC 侧 shadow-client 推导交还 flag；与 isInteractive 一样做布尔严格校验。
  screen_state: ['state', 'isInteractive', 'locked', 'secure'],
  foreground_app: ['packageName', 'changed'],
  notification_posted: ['packageName', 'channel', 'id', 'postedAt', 'category', 'titleHash', 'title', 'text'],
  battery_state: ['level', 'plugged', 'charging'],
  connectivity_state: ['connected', 'type'],
}

// 功能性通过 case 的通知正文白名单；必须与 NotificationEventService.kt 的 CONTENT_PACKAGES 同步。
// 其他包即使手机侧误发 title/text，这里也会丢弃。
const NOTIFICATION_CONTENT_PACKAGES = new Set(
  String(process.env.DSH_PERSONAL_AGENT_CONTENT_PACKAGES ?? 'com.coloros.alarmclock,com.dsh.mobilebridge')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== ''),
)

/**
 * 当前生效的通知正文白名单（只读）。
 * 这是 PC 侧的最后一道过滤：手机端即使误发 title/text，不在这里的包也会被丢掉。
 * 真正的采集白名单在手机端 NotificationEventService.CONTENT_PACKAGES，两边需同步。
 */
export function notificationContentPackages() {
  return Array.from(NOTIFICATION_CONTENT_PACKAGES)
}

const sha256Prefix = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)

const asBool = (value) => (typeof value === 'boolean' ? value : undefined)
const asNum = (value) => (Number.isFinite(value) ? value : undefined)
const asText = (value, max = 120) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined

/**
 * 把手机侧原始 event 帧归一化为 Personal Agent 事件信封。
 * 任何未知字段一律丢弃；不合法返回 null（fail-closed）。
 */
export function normalizeDeviceEvent(raw, { now = Date.now() } = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const event = typeof raw.event === 'string' ? raw.event.trim() : ''
  if (!SUPPORTED_EVENTS.has(event)) return null

  const source = raw.payload !== null && typeof raw.payload === 'object' ? raw.payload : {}
  // Agent 自身产生的事件不参与规则触发，防止 trigger → action → trigger 死循环。
  if (source.origin === 'agent') return null

  const payload = {}
  for (const key of SAFE_FIELDS[event]) {
    if (source[key] !== undefined) payload[key] = source[key]
  }

  if (event === 'screen_state') {
    const state = asText(payload.state, 16)
    if (!['on', 'off', 'dozing', 'unknown'].includes(state)) return null
    payload.state = state
    // 三个布尔字段同一规则：非 boolean 一律删键（不是写成 false），
    // 让下游（shadow tracker / rule engine）能区分「没上报」与「上报为 false」。
    for (const key of ['isInteractive', 'locked', 'secure']) {
      const flag = asBool(payload[key])
      if (flag !== undefined) payload[key] = flag
      else delete payload[key]
    }
  }

  if (event === 'foreground_app' || event === 'notification_posted') {
    const pkg = asText(payload.packageName, 180)
    if (pkg !== undefined && PACKAGE_RE.test(pkg)) payload.packageName = pkg
    else delete payload.packageName
    const changed = asBool(payload.changed)
    if (changed !== undefined) payload.changed = changed
    else delete payload.changed
  }

  if (event === 'notification_posted') {
    const channel = asText(payload.channel, 80)
    const category = asText(payload.category, 80)
    const id = asText(payload.id, 120)
    const postedAt = asNum(payload.postedAt)
    const titleHash = asText(payload.titleHash, 32)
    const pkg = payload.packageName
    const contentAllowed = pkg !== undefined && NOTIFICATION_CONTENT_PACKAGES.has(pkg)
    const title = contentAllowed ? asText(payload.title, 240) : undefined
    const text = contentAllowed ? asText(payload.text, 1000) : undefined
    delete payload.channel
    delete payload.category
    delete payload.id
    delete payload.postedAt
    delete payload.titleHash
    delete payload.title
    delete payload.text
    if (channel !== undefined) payload.channel = channel
    if (category !== undefined) payload.category = category
    if (id !== undefined) payload.id = id
    if (postedAt !== undefined) payload.postedAt = postedAt
    if (titleHash !== undefined && /^[a-f0-9]{8,32}$/.test(titleHash)) payload.titleHash = titleHash
    // 只有白名单包才保留正文；默认路径仍然只保留元数据。
    if (title !== undefined) payload.title = title
    if (text !== undefined) payload.text = text
  }

  if (event === 'battery_state') {
    const level = asNum(payload.level)
    const plugged = asBool(payload.plugged)
    const charging = asBool(payload.charging)
    delete payload.level
    delete payload.plugged
    delete payload.charging
    if (level !== undefined) payload.level = Math.max(0, Math.min(100, level))
    if (plugged !== undefined) payload.plugged = plugged
    if (charging !== undefined) payload.charging = charging
  }

  if (event === 'connectivity_state') {
    const connected = asBool(payload.connected)
    const type = asText(payload.type, 32)
    delete payload.connected
    delete payload.type
    if (connected !== undefined) payload.connected = connected
    if (type !== undefined) payload.type = type
  }

  const dedupeKey = sha256Prefix(
    JSON.stringify([event, payload.packageName ?? '', payload.state ?? '', payload.id ?? '', payload.titleHash ?? '']),
  )

  return {
    event,
    ts: now,
    dedupeKey,
    payload,
  }
}
