// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * EventEnvelope v2 与运行契约（lib/personal-agent/contracts.js）的用例。
 * 重点：v1 帧不被拒收、eventId 重发稳定、隐私分级会剥离敏感正文、
 * RunRecord/ActionInvocation 的非法形状一律 fail-closed。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeDeviceEvent, PRIVACY_CLASSES, SCHEMA_VERSION } from '../lib/personal-agent/event-envelope.js'
import {
  actionIdempotencyKey,
  validateActionInvocation,
  validateGrantShape,
  validateRunRecord,
} from '../lib/personal-agent/contracts.js'

const notification = (payload = {}, extra = {}) =>
  normalizeDeviceEvent(
    { event: 'notification_posted', payload: { packageName: 'com.coloros.alarmclock', ...payload }, ...extra },
    { now: 1000 },
  )

test('v2 信封带 schemaVersion 与确定性 eventId，老 v1 帧照常接收', () => {
  const event = notification({ title: '闹钟', text: '起床' })
  assert.ok(event)
  assert.equal(event.schemaVersion, SCHEMA_VERSION)
  assert.equal(event.sourceId, 'local')
  assert.equal(event.occurredAt, 1000)
  assert.match(event.eventId, /^auto-[a-f0-9]{16}$/)
  assert.equal(event.privacyClass, 'content')

  // 同一帧重发：eventId 稳定，PC 端才能用 (sourceId, eventId) 幂等。
  assert.equal(notification({ title: '闹钟', text: '起床' }).eventId, event.eventId)
  // eventId 跟随 dedupeKey：后者只含元数据（包名/状态/id/标题哈希），
  // 因此正文变化不改 eventId（正文本就不参与去重），元数据变化才改。
  assert.equal(notification({ title: '闹钟', text: '再睡会' }).eventId, event.eventId)
  assert.notEqual(notification({ id: 'other-notification' }).eventId, event.eventId)
})

test('手机显式提供的 eventId/sourceId/occurredAt/correlationId 被保留，非法值丢弃', () => {
  const event = notification(
    {},
    {
      eventId: 'dev-5-000123',
      sourceId: 'device-oppo',
      occurredAt: 900,
      correlationId: 'conv-42',
      traceId: 'trace-7',
    },
  )
  assert.equal(event.eventId, 'dev-5-000123')
  assert.equal(event.sourceId, 'device-oppo')
  assert.equal(event.occurredAt, 900)
  assert.equal(event.correlationId, 'conv-42')
  assert.equal(event.traceId, 'trace-7')

  const bad = notification({}, { eventId: 'bad id!', sourceId: '', correlationId: 42 })
  assert.match(bad.eventId, /^auto-/)
  assert.equal(bad.sourceId, 'local')
  assert.equal(bad.correlationId, undefined)
})

test('隐私分级：缺省元数据为 metadata；声明 sensitive 时正文不入信封', () => {
  const meta = notification()
  assert.equal(meta.privacyClass, 'metadata')
  assert.equal(meta.payload.title, undefined)

  const sensitive = notification({ title: '验证码', text: '123456' }, { privacyClass: 'sensitive' })
  assert.equal(sensitive.privacyClass, 'sensitive')
  assert.equal(sensitive.payload.title, undefined)
  assert.equal(sensitive.payload.text, undefined)
  assert.equal(sensitive.payload.packageName, 'com.coloros.alarmclock')

  const unknown = notification({}, { privacyClass: 'top-secret' })
  assert.equal(unknown.privacyClass, 'metadata')
  assert.deepEqual([...PRIVACY_CLASSES], ['metadata', 'content', 'sensitive'])
})

test('非白名单包的正文仍被丢弃，隐私分级不影响既有边界', () => {
  const event = normalizeDeviceEvent(
    {
      event: 'notification_posted',
      payload: { packageName: 'com.example.chat', title: 'SECRET', text: 'SECRET' },
      privacyClass: 'content',
    },
    { now: 1 },
  )
  assert.equal(event.payload.title, undefined)
  assert.equal(event.payload.text, undefined)
  // 隐私分级是发送方的声明，不因正文被白名单过滤而降级；实际载荷仍只有元数据。
  assert.equal(event.privacyClass, 'content')
  assert.deepEqual(Object.keys(event.payload).sort(), ['packageName'])
})

const grant = (overrides = {}) => ({
  grantId: 'grant-1',
  ruleId: 'rule-1',
  allowedActions: ['notify'],
  ...overrides,
})

test('grant 形状校验：默认拒绝空动作表、去重动作、保留可选字段', () => {
  const ok = validateGrantShape(grant({ allowedActions: ['notify', 'notify', 'agent.run'], expiresAt: 5000 }))
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.grant.allowedActions, ['notify', 'agent.run'])
  assert.equal(ok.grant.ruleRevision, 1)
  assert.equal(ok.grant.expiresAt, 5000)

  assert.equal(validateGrantShape(grant({ allowedActions: [] })).error, 'grant-requires-allowed-actions')
  assert.equal(validateGrantShape(grant({ grantId: '' })).error, 'invalid-grant-id')
  assert.equal(validateGrantShape(grant({ allowedActions: ['notify', 'bad action'] })).error, 'invalid-grant-action')
  assert.equal(validateGrantShape(grant({ expiresAt: -1 })).error, 'invalid-grant-expiry')
  assert.equal(validateGrantShape(null).error, 'grant-must-be-object')
})

test('grant 数据范围校验：可选 packages/contacts，非法形状拒绝（PRD M4-F6）', () => {
  const ok = validateGrantShape(grant({ dataScope: { packages: ['com.a', 'com.a', 'com.b'], contacts: true } }))
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.grant.dataScope.packages, ['com.a', 'com.b'])
  assert.equal(ok.grant.dataScope.contacts, true)

  // 不带 dataScope 时字段缺席（不是空对象），兼容存量 grant。
  assert.equal(validateGrantShape(grant({})).grant.dataScope, undefined)

  assert.equal(validateGrantShape(grant({ dataScope: 'packages' })).error, 'invalid-grant-data-scope')
  assert.equal(validateGrantShape(grant({ dataScope: { packages: [] } })).error, 'invalid-grant-data-scope')
  assert.equal(validateGrantShape(grant({ dataScope: { packages: ['com a'] } })).error, 'invalid-grant-data-scope')
  assert.equal(validateGrantShape(grant({ dataScope: { contacts: 'yes' } })).error, 'invalid-grant-data-scope')
})

test('动作调用：幂等键确定性、授权外动作拒绝、参数必须是对象', () => {
  assert.equal(actionIdempotencyKey('run-1', 2, 'notify'), 'run-1:2:notify')
  assert.equal(actionIdempotencyKey('run-1', 2, 'notify'), actionIdempotencyKey('run-1', 2, 'notify'))
  assert.equal(actionIdempotencyKey('run-1', -1, 'notify'), null)
  assert.equal(actionIdempotencyKey('', 2, 'notify'), null)

  const base = { action: 'notify', args: { title: 'hi' }, provenance: 'rule', runId: 'run-1', stepId: 0, grant: grant() }
  const ok = validateActionInvocation(base)
  assert.equal(ok.ok, true)
  assert.equal(ok.invocation.idempotencyKey, 'run-1:0:notify')

  assert.equal(validateActionInvocation({ ...base, action: 'agent.run' }).error, 'action-not-in-grant')
  assert.equal(validateActionInvocation({ ...base, args: 'not-object' }).error, 'args-must-be-object')
  assert.equal(validateActionInvocation({ ...base, provenance: 'user' }).error, 'invalid-provenance')
  assert.equal(validateActionInvocation({ ...base, runId: 'x' }).error, 'invalid-run-id')
  assert.equal(validateActionInvocation({ ...base, stepId: 1.5 }).error, 'invalid-step-id')
  assert.equal(validateActionInvocation({ ...base, grant: { grantId: 'g', ruleId: 'r', allowedActions: [] } }).error, 'grant-requires-allowed-actions')
})

test('RunRecord：合法记录被规范化，非法状态/用量/步骤 fail-closed', () => {
  const input = {
    runId: 'run-2026-12-23-0001',
    jobId: 'job-1',
    ruleId: 'rule-1',
    trigger: { source: 'rule', eventId: 'evt-1' },
    backend: 'b0',
    status: 'succeeded',
    steps: [
      { stepNo: 0, kind: 'model_call', inputSummary: 'prompt', outputSummary: 'ok', latencyMs: 120 },
      { kind: 'approval', latencyMs: 0 },
    ],
    usage: { tokensIn: 100, tokensOut: 20, costEstimate: 0.01, latencyMs: 140 },
    createdAt: 1000,
    finishedAt: 1140,
    unknownField: 'dropped',
  }
  const checked = validateRunRecord(input)
  assert.equal(checked.ok, true)
  assert.equal(checked.record.unknownField, undefined)
  assert.equal(checked.record.steps.length, 2)
  assert.equal(checked.record.steps[1].stepNo, 1)
  assert.deepEqual(checked.record.usage, { tokensIn: 100, tokensOut: 20, costEstimate: 0.01, latencyMs: 140 })

  assert.equal(validateRunRecord({ ...input, status: 'done' }).error, 'invalid-status')
  assert.equal(validateRunRecord({ ...input, backend: 'c' }).error, 'invalid-backend')
  assert.equal(validateRunRecord({ ...input, trigger: { source: 'webhook' } }).error, 'invalid-trigger-source')
  assert.equal(validateRunRecord({ ...input, usage: { tokensIn: -1 } }).error, 'invalid-usage-tokensIn')
  assert.equal(validateRunRecord({ ...input, steps: [{ kind: 'shell' }] }).error, 'step-0-invalid-kind')
  assert.equal(validateRunRecord({ ...input, createdAt: undefined }).error, 'invalid-created-at')
  assert.equal(validateRunRecord({ ...input, status: 'running' }).error, 'finished-at-requires-terminal-status')
  assert.equal(validateRunRecord(null).error, 'run-must-be-object')
})
