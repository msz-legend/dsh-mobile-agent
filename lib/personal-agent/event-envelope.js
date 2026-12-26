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
 *
 * v2 增量（PRD M2-F1）：在 v1 字段基础上补 eventId/schemaVersion/sourceId/
 * occurredAt/receivedAt/correlationId/traceId/privacyClass。
 * 兼容策略：所有新字段都可缺省；缺省时由本模块按确定性规则补齐，
 * 老版本手机不升级也不会被拒收，v1 消费方忽略多余字段即可。
 */

import { createHash } from 'node:crypto'

export const SUPPORTED_EVENTS = new Set([
  'screen_state',
  'foreground_app',
  'notification_posted',
  'battery_state',
  'connectivity_state',
  // 手机应用 update_config 后的回执（通知正文白名单变更已生效与否）。
  'config_applied',
])

export const SCHEMA_VERSION = 2

/**
 * 隐私分级（PRD M2-F5）：
 * - metadata：只有包名/状态/哈希等元数据；
 * - content：含通知标题/正文等用户内容；
 * - sensitive：调用方明确标为敏感，内容字段一律在入队前剥离。
 */
export const PRIVACY_CLASSES = new Set(['metadata', 'content', 'sensitive'])

export const PACKAGE_RE = /^[a-zA-Z][a-zA-Z0-9_.]{1,120}$/
// 事件 ID 由手机侧生成（UUID/时间戳序号均可），只允许稳定、可落库、可做唯一约束的字符。
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/
const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const CORRELATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/

const SAFE_FIELDS = {
  // locked/secure：App 侧（keyguard + FLAG_SECURE）随 screen_state 上报的布尔，
  // 供 PC 侧 shadow-client 推导交还 flag；与 isInteractive 一样做布尔严格校验。
  screen_state: ['state', 'isInteractive', 'locked', 'secure'],
  foreground_app: ['packageName', 'changed'],
  notification_posted: ['packageName', 'channel', 'id', 'postedAt', 'category', 'titleHash', 'title', 'text', 'state'],
  battery_state: ['level', 'plugged', 'charging'],
  connectivity_state: ['connected', 'type'],
  config_applied: ['kind', 'packages', 'applied'],
}

// 功能性通过 case 的通知正文白名单；必须与 NotificationPolicy.kt 的 contentPackages 同步。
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
 * 真正的采集白名单在手机端 NotificationPolicy.contentPackages，两边需同步。
 */
export function notificationContentPackages() {
  return Array.from(NOTIFICATION_CONTENT_PACKAGES)
}

/**
 * 把 settings 表里的 notification_content_packages 值（JSON 数组）解析为集合。
 * 非法输入返回 null（fail-closed，调用方回退默认白名单），与模块默认保持同一形状。
 */
export function contentPackagesFromSetting(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 64) return null
  const set = new Set()
  for (const item of parsed) {
    if (typeof item !== 'string' || !PACKAGE_RE.test(item) || item.length > 180) return null
    set.add(item)
  }
  return set
}

const sha256Prefix = (value) => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)

const asBool = (value) => (typeof value === 'boolean' ? value : undefined)
const asNum = (value) => (Number.isFinite(value) ? value : undefined)
const asText = (value, max = 120) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined

const asId = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : undefined)

const asTimestamp = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined)

/**
 * 触发来源的可读摘要，只带元数据（事件类型、包名、状态、kind、规则），绝不带通知标题/正文。
 * 用于审批卡与手机通知，让用户知道「是什么触发了这次运行」。
 */
export function summarizeTrigger(env) {
  if (env === null || env === undefined) return null
  const payload = env.payload ?? {}
  const parts = [String(env.event ?? 'event')]
  for (const [field, label] of [['packageName', null], ['state', null], ['kind', 'kind'], ['ruleId', 'rule']]) {
    const value = payload[field]
    if (typeof value === 'string' && value !== '') parts.push(label === null ? value : `${label}=${value}`)
  }
  return parts.join(' · ').slice(0, 200)
}

/**
 * 把手机侧原始 event 帧归一化为 Personal Agent 事件信封。
 * 任何未知字段一律丢弃；不合法返回 null（fail-closed）。
 */
export function normalizeDeviceEvent(raw, { now = Date.now(), sourceId = 'local', contentPackages } = {}) {
  if (raw === null || typeof raw !== 'object') return null
  const event = typeof raw.event === 'string' ? raw.event.trim() : ''
  if (!SUPPORTED_EVENTS.has(event)) return null

  // 控制平面路径总是带 payload；直接调用方可能把字段平铺在顶层，此时按已知字段聚成 payload。
  const source =
    raw.payload !== null && typeof raw.payload === 'object'
      ? raw.payload
      : Object.fromEntries(SAFE_FIELDS[event].filter((key) => raw[key] !== undefined).map((key) => [key, raw[key]]))
  // Agent 自身产生的事件不参与规则触发，防止 trigger → action → trigger 死循环。
  if (source.origin === 'agent' || raw.origin === 'agent') return null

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
    // 通知状态：posted（默认，老版本手机不带该字段）、removed、active（重连快照）。
    const state = asText(payload.state, 16)
    const pkg = payload.packageName
    const contentAllowed = pkg !== undefined && (contentPackages ?? NOTIFICATION_CONTENT_PACKAGES).has(pkg)
    const title = contentAllowed ? asText(payload.title, 240) : undefined
    const text = contentAllowed ? asText(payload.text, 1000) : undefined
    delete payload.channel
    delete payload.category
    delete payload.id
    delete payload.postedAt
    delete payload.titleHash
    delete payload.title
    delete payload.text
    delete payload.state
    if (channel !== undefined) payload.channel = channel
    if (category !== undefined) payload.category = category
    if (id !== undefined) payload.id = id
    if (postedAt !== undefined) payload.postedAt = postedAt
    if (titleHash !== undefined && /^[a-f0-9]{8,32}$/.test(titleHash)) payload.titleHash = titleHash
    if (state !== undefined && ['posted', 'removed', 'active'].includes(state)) payload.state = state
    // 只有白名单包才保留正文；默认路径仍然只保留元数据。
    // removed/active 是状态变更，不携带正文，避免重复暴露旧内容。
    if (state === undefined || state === 'posted') {
      if (title !== undefined) payload.title = title
      if (text !== undefined) payload.text = text
    }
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

  // 隐私分级：显式声明优先；缺省有正文即为 content，否则 metadata。
  // sensitive 级在这里就把正文剥离，后面的日志/模型输入/记忆都拿不到原文。
  const declaredPrivacy = asText(raw.privacyClass, 16)
  const privacyClass = PRIVACY_CLASSES.has(declaredPrivacy)
    ? declaredPrivacy
    : payload.title !== undefined || payload.text !== undefined
      ? 'content'
      : 'metadata'
  if (privacyClass === 'sensitive') {
    delete payload.title
    delete payload.text
  }

  const receivedAt = asTimestamp(now) ?? Date.now()
  const envelopeSource = asId(raw.sourceId, SOURCE_ID_RE) ?? asId(sourceId, SOURCE_ID_RE) ?? 'local'
  const occurredAt = asTimestamp(raw.occurredAt) ?? receivedAt
  // eventId 缺省时从内容指纹确定性生成：同一帧重发得到同一个 id，
  // PC 端 (sourceId, eventId) 唯一约束才能吞掉重放；手机升级后改发真实 id。
  const eventId = asId(raw.eventId, EVENT_ID_RE) ?? `auto-${dedupeKey}`

  return {
    event,
    ts: now,
    dedupeKey,
    payload,
    schemaVersion: SCHEMA_VERSION,
    eventId,
    sourceId: envelopeSource,
    occurredAt,
    receivedAt,
    correlationId: asId(raw.correlationId, CORRELATION_ID_RE),
    traceId: asId(raw.traceId, CORRELATION_ID_RE),
    privacyClass,
  }
}
