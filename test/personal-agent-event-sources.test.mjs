// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Webhook 事件源：验真、归一化，并且归一化后的事件能直接落进事件库（幂等）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventSourceRegistry, createWebhookSource } from '../lib/personal-agent/event-sources.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createPersonalAgent } from '../lib/personal-agent.js'

const NOW = 1_700_000_000_000

const sign = (secret, timestamp, body) =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`

test('webhook：未配置 secret 时关闭', () => {
  const source = createWebhookSource({ now: () => NOW })
  assert.deepEqual(source.verify('{}', {}), { ok: false, error: 'webhook-disabled' })
})

test('webhook：签名、时间窗与头部缺失', () => {
  const source = createWebhookSource({ secret: 's3cret', now: () => NOW })
  const body = JSON.stringify({ eventId: 'wh-event-0001' })
  const headers = { 'X-Webhook-Timestamp': String(NOW), 'X-Webhook-Signature': sign('s3cret', NOW, body) }
  assert.deepEqual(source.verify(body, headers), { ok: true })
  assert.deepEqual(source.verify(body, {}), { ok: false, error: 'missing-signature' })
  assert.deepEqual(source.verify(body, { ...headers, 'X-Webhook-Signature': 'sha256=deadbeef' }), { ok: false, error: 'bad-signature' })
  assert.deepEqual(source.verify(body, { ...headers, 'X-Webhook-Timestamp': String(NOW - 6 * 60_000) }), { ok: false, error: 'stale-timestamp' })
})

test('webhook：归一化为 EventEnvelope v2，缺失 eventId 拒绝，sensitive 剥离正文', () => {
  const source = createWebhookSource({ id: 'hook-1', now: () => NOW })
  const env = source.normalize({ eventId: 'wh-event-0002', event: 'build_finished', payload: { repo: 'x' } })
  assert.equal(env.schemaVersion, 2)
  assert.equal(env.sourceId, 'hook-1')
  assert.equal(env.eventId, 'wh-event-0002')
  assert.equal(env.receivedAt, NOW)
  assert.equal(env.occurredAt, NOW)
  assert.equal(env.privacyClass, 'metadata')
  assert.equal(env.event, 'webhook')
  assert.equal(env.dedupeKey, 'webhook|hook-1|wh-event-0002')
  assert.deepEqual(env.payload, { repo: 'x', kind: 'build_finished' })
  assert.throws(() => source.normalize({ event: 'x' }), { code: 'invalid-event-id' })
  assert.throws(() => source.normalize('not json'), { code: 'invalid-webhook-body' })
  // JSON 合法但不是对象同样拒绝。
  assert.throws(() => source.normalize('[]'), { code: 'invalid-webhook-body' })
  assert.throws(() => source.normalize('null'), { code: 'invalid-webhook-body' })
  const sensitive = source.normalize({
    eventId: 'wh-event-0003',
    privacyClass: 'sensitive',
    payload: { title: 't', text: 'body', message: 'secret', kind: 'alert', keep: 1 },
  })
  // 任意键的自由文本都被剥离，只留结构字段与非字符串值。
  assert.deepEqual(sensitive.payload, { kind: 'alert', keep: 1 })
})

test('webhook：归一化事件直接落库，重复投递幂等', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-webhook-'))
  const store = createEventStore({ filePath: join(dir, 'events.sqlite') })
  try {
    const source = createWebhookSource({ now: () => NOW })
    const env = source.normalize({ eventId: 'wh-event-0004', event: 'deploy_done', payload: { ok: true } })
    const first = store.appendEvent(env, { consumers: ['rule-engine'] })
    const second = store.appendEvent(env, { consumers: ['rule-engine'] })
    assert.equal(first.accepted, true)
    assert.equal(second.duplicate, true)
    const [stored] = store.listEvents({ limit: 1 })
    assert.equal(stored.eventId, 'wh-event-0004')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('适配器登记表：注册、查询与列表', () => {
  const registry = createEventSourceRegistry()
  const source = createWebhookSource({ id: 'hook-2' })
  registry.register(source)
  assert.equal(registry.get('webhook'), source)
  assert.deepEqual(registry.list(), [{ id: 'hook-2', kind: 'webhook', requiredScopes: [] }])
  assert.throws(() => registry.register({}), { code: 'invalid-event-source' })
})

test('webhook 端到端：验真后触发规则，重复投递不重复执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-webhook-e2e-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  try {
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      webhookSecret: 's3cret',
    })
    const ts = Date.now()
    const rule = await agent.upsertRule({
      id: 'hook-rule',
      trigger: { event: 'webhook' },
      action: { type: 'notify', message: 'webhook 到达' },
    })
    assert.equal(rule.ok, true, rule.error)

    const raw = JSON.stringify({ eventId: 'wh-event-0005', event: 'deploy_done', payload: { repo: 'x' } })
    const headers = { 'x-webhook-timestamp': String(ts), 'x-webhook-signature': sign('s3cret', ts, raw) }
    const first = await agent.receiveWebhook(raw, headers)
    assert.equal(first.ok, true, first.error)
    assert.equal(first.decisions.length, 1)
    assert.equal(first.decisions[0].outcome, 'notified')
    const second = await agent.receiveWebhook(raw, headers)
    assert.equal(second.duplicate, true)
    assert.equal(second.decisions.length, 0)
    const forged = await agent.receiveWebhook(raw, { ...headers, 'x-webhook-signature': 'sha256=deadbeef' })
    assert.deepEqual(forged, { ok: false, error: 'bad-signature' })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

const signWithNonce = (secret, timestamp, nonce, body) =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${nonce}.${body}`).digest('hex')}`

test('webhook：可选 nonce 防重放', () => {
  let clock = NOW
  const source = createWebhookSource({ secret: 's3cret', now: () => clock, maxSkewMs: 60_000 })
  const body = JSON.stringify({ eventId: 'wh-nonce-0001' })
  const headers = (nonce, signature) => ({
    'X-Webhook-Timestamp': String(NOW),
    'X-Webhook-Nonce': nonce,
    'X-Webhook-Signature': signature,
  })
  const nonce = 'nonce-0001'
  const signature = signWithNonce('s3cret', NOW, nonce, body)
  assert.deepEqual(source.verify(body, headers(nonce, signature)), { ok: true })
  assert.deepEqual(source.verify(body, headers(nonce, signature)), { ok: false, error: 'webhook-replayed' })
  assert.deepEqual(source.verify(body, headers('bad nonce', signature)), { ok: false, error: 'invalid-webhook-nonce' })
  // 签名错误不会占用 nonce。
  assert.deepEqual(source.verify(body, headers('nonce-0002', 'sha256=deadbeef')), { ok: false, error: 'bad-signature' })
  assert.deepEqual(source.verify(body, headers('nonce-0002', signWithNonce('s3cret', NOW, 'nonce-0002', body))), { ok: true })
  // 时间窗过期后 nonce 记录也随之淘汰，可重新使用。
  clock = NOW + 120_001
  assert.deepEqual(
    source.verify(body, {
      'X-Webhook-Timestamp': String(clock),
      'X-Webhook-Nonce': nonce,
      'X-Webhook-Signature': signWithNonce('s3cret', clock, nonce, body),
    }),
    { ok: true },
  )
})

test('webhook：入站限流在验真之前扣令牌，容量耗尽拒绝，时间推进恢复', () => {
  let clock = NOW
  const source = createWebhookSource({ secret: 's3cret', now: () => clock, rateCapacity: 2, rateRefillPerMs: 1_000 })
  const body = JSON.stringify({ eventId: 'wh-rate-0001' })
  // 无签名请求也占配额（限流先于验真），两次后桶空。
  assert.deepEqual(source.verify(body, {}), { ok: false, error: 'missing-signature' })
  assert.deepEqual(source.verify(body, {}), { ok: false, error: 'missing-signature' })
  assert.deepEqual(source.verify(body, {}), { ok: false, error: 'webhook-rate-limited' })
  // 每秒补一个令牌：推进 1 秒后恰好恢复一次有效验真机会。
  clock = NOW + 1_000
  const signature = signWithNonce('s3cret', clock, 'nonce-rate-0001', body)
  assert.deepEqual(
    source.verify(body, { 'X-Webhook-Timestamp': String(clock), 'X-Webhook-Nonce': 'nonce-rate-0001', 'X-Webhook-Signature': signature }),
    { ok: true },
  )
  assert.deepEqual(source.verify(body, {}), { ok: false, error: 'webhook-rate-limited' })
})
