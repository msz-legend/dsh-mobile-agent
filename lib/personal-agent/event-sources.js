// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 事件源适配器（PRD M3 / 里程碑 6 连接器的最小形态）。
 * 每个适配器负责：验真（verify，可选）→ 归一化为 EventEnvelope v2（normalize）。
 * 归一化后的事件仍然走同一条 持久化 → 规则 → 授权 → 执行 管道，
 * 连接器不拥有任何特权，也不直接调用动作。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createRateLimiter } from './rate-limiter.js'

const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,159}$/
const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const CORRELATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/
const PRIVACY_CLASSES = new Set(['metadata', 'content', 'sensitive'])
// 敏感事件里允许保留的字符串字段：只放结构性元数据，不放任何正文。
const SENSITIVE_PAYLOAD_KEYS = new Set(['kind', 'packageName', 'id', 'state', 'channel', 'level', 'source'])

const headerOf = (headers, name) => {
  if (headers === null || headers === undefined) return undefined
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return typeof value === 'string' ? value : undefined
  }
  return undefined
}

const asString = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

const webhookError = (code, message) => Object.assign(new Error(message ?? code), { code })

/**
 * Webhook 事件源。
 * 签名约定：`X-Webhook-Timestamp: <epoch 毫秒>`，
 * `X-Webhook-Signature: sha256=<hex HMAC-SHA256(timestamp + "." + rawBody)>`。
 * 可选 `X-Webhook-Nonce`（8 到 128 位安全字符）：带 nonce 时签名覆盖
 * `timestamp + "." + nonce + "." + rawBody`，且同一 nonce 在时间窗内只接受一次，
 * 用于防重放；不带 nonce 的旧发送方仍可工作，重放由事件 ID 幂等兜底。
 * 入站限流（PRD M1-F5）：令牌桶按端点计数（容量 rateCapacity、每 rateRefillPerMs
 * 毫秒补一个），签名校验之前扣令牌——伪造请求同样消耗配额，洪水打不进验真逻辑。
 * 未配置 secret 时 verify 恒为关闭（返回 webhook-disabled），由调用方决定是否注册该端点。
 */
export function createWebhookSource({ id = 'webhook', secret = null, now = Date.now, maxSkewMs = 5 * 60_000, nonceTtlMs = null, rateCapacity = 30, rateRefillPerMs = 2_000 } = {}) {
  const sourceId = SOURCE_ID_RE.test(String(id)) ? String(id) : 'webhook'
  const hasSecret = typeof secret === 'string' && secret !== ''
  const seenNonces = new Map()
  const nonceTtl = Number.isFinite(nonceTtlMs) && nonceTtlMs > 0 ? nonceTtlMs : maxSkewMs * 2
  const rateLimiter = createRateLimiter({
    capacity: Number.isFinite(rateCapacity) && rateCapacity > 0 ? Math.floor(rateCapacity) : 30,
    refillPerMs: Number.isFinite(rateRefillPerMs) && rateRefillPerMs > 0 ? rateRefillPerMs : 2_000,
    now,
  })

  const verify = (raw, headers = {}) => {
    if (!hasSecret) return { ok: false, error: 'webhook-disabled' }
    // 限流在验真之前：无效请求也占配额，把拒绝成本压在签名计算之前。
    if (!rateLimiter.take('webhook')) return { ok: false, error: 'webhook-rate-limited' }
    const timestamp = headerOf(headers, 'x-webhook-timestamp')
    const signature = headerOf(headers, 'x-webhook-signature')
    if (timestamp === undefined || signature === undefined) return { ok: false, error: 'missing-signature' }
    const ts = Number(timestamp)
    if (!Number.isFinite(ts) || Math.abs(now() - ts) > maxSkewMs) return { ok: false, error: 'stale-timestamp' }
    const nonce = headerOf(headers, 'x-webhook-nonce')
    if (nonce !== undefined && !NONCE_RE.test(nonce)) return { ok: false, error: 'invalid-webhook-nonce' }
    const body = typeof raw === 'string' ? raw : JSON.stringify(raw)
    const signed = nonce === undefined ? `${timestamp}.${body}` : `${timestamp}.${nonce}.${body}`
    const expected = createHmac('sha256', secret).update(signed).digest('hex')
    const given = signature.replace(/^sha256=/, '')
    const a = Buffer.from(expected)
    const b = Buffer.from(given)
    if (!(a.length === b.length && timingSafeEqual(a, b))) return { ok: false, error: 'bad-signature' }
    if (nonce !== undefined) {
      // 只有签名通过才占用 nonce，避免伪造请求把合法 nonce 毒化。
      const at = now()
      for (const [key, expiresAt] of seenNonces) {
        if (expiresAt <= at) seenNonces.delete(key)
      }
      if (seenNonces.has(nonce)) return { ok: false, error: 'webhook-replayed' }
      seenNonces.set(nonce, at + nonceTtl)
    }
    return { ok: true }
  }

  const normalize = (raw, { sourceId: overrideSource, receivedAt = now() } = {}) => {
    let body = raw
    if (typeof raw === 'string') {
      try {
        body = JSON.parse(raw)
      } catch {
        throw webhookError('invalid-webhook-body', 'webhook body is not JSON')
      }
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw webhookError('invalid-webhook-body', 'webhook body must be an object')
    }
    const eventId = asString(body.eventId)
    if (eventId === null || !EVENT_ID_RE.test(eventId)) {
      throw webhookError('invalid-event-id', 'webhook body needs a valid eventId for idempotency')
    }
    // 规则只认 event='webhook'：不同来源的语义放在 payload.kind，靠条件树区分，
    // 避免为每个外部系统新增一种事件类型。
    const kind = asString(body.event)
    const envelopeSource = asString(overrideSource) ?? asString(body.sourceId) ?? sourceId
    if (!SOURCE_ID_RE.test(envelopeSource)) throw webhookError('invalid-source-id')
    const payload = body.payload !== null && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : {}
    if (kind !== null && payload.kind === undefined) payload.kind = kind
    const privacy = asString(body.privacyClass)
    const privacyClass = PRIVACY_CLASSES.has(privacy ?? '') ? privacy : 'metadata'
    if (privacyClass === 'sensitive') {
      // 敏感事件只保留结构性元数据：非字符串值＋已知的结构字段，
      // 其余自由文本（title/text/message/body 等任意键）一律不落库。
      for (const [key, value] of Object.entries(payload)) {
        const structural = typeof value === 'number' || typeof value === 'boolean'
        if (!structural && !SENSITIVE_PAYLOAD_KEYS.has(key)) delete payload[key]
      }
    }
    const toId = (value) => {
      const text = asString(value)
      return text !== null && CORRELATION_ID_RE.test(text) ? text : undefined
    }
    const occurredAt = Number.isFinite(body.occurredAt) ? body.occurredAt : receivedAt
    return {
      event: 'webhook',
      ts: receivedAt,
      dedupeKey: `webhook|${envelopeSource}|${eventId}`,
      payload,
      schemaVersion: 2,
      eventId,
      sourceId: envelopeSource,
      occurredAt,
      receivedAt,
      correlationId: toId(body.correlationId),
      traceId: toId(body.traceId),
      privacyClass,
    }
  }

  return { id: sourceId, kind: 'webhook', requiredScopes: [], verify, normalize }
}

/** 适配器登记表：按 kind 取源，供门面/管理面统一接入。 */
export function createEventSourceRegistry() {
  const sources = new Map()
  return {
    register(source) {
      if (!source || typeof source.kind !== 'string' || typeof source.normalize !== 'function') {
        throw webhookError('invalid-event-source')
      }
      sources.set(source.kind, source)
      return source
    },
    get(kind) {
      return sources.get(kind) ?? null
    },
    list() {
      return [...sources.values()].map((source) => ({
        id: source.id,
        kind: source.kind,
        requiredScopes: Array.isArray(source.requiredScopes) ? source.requiredScopes : [],
      }))
    },
  }
}
