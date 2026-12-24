// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { buildOtlpPayload, postOtlpTraces } from '../lib/personal-agent/trace-export.js'

test('OTLP 轨迹导出：run 与步骤转成 resourceSpans，且不泄露正文', () => {
  const store = createEventStore({ now: () => 1_000_000 })
  try {
    store.startRun({
      runId: 'run-1',
      jobId: 'job-1',
      ruleId: 'rule-1',
      eventSourceId: 'phone',
      eventId: 'evt-1',
      mode: 'execute',
      traceId: 'trace-abc',
    })
    store.appendRunStep('run-1', {
      kind: 'tool_call',
      detail: { action: 'get_ui_tree', argsDigest: 'deadbeef', secret: 'sk-should-not-export', text: '7:30 起床' },
    })
    store.finishRun('run-1', {
      status: 'succeeded',
      provider: 'openai',
      model: 'gpt-test',
      inputTokens: 12,
      outputTokens: 5,
      outputSummary: '机密摘要',
      latencyMs: 350,
    })
    const payload = buildOtlpPayload({ eventStore: store, runId: 'run-1' })
    const spans = payload.resourceSpans[0].scopeSpans[0].spans
    assert.equal(spans.length, 2)
    assert.equal(spans[0].traceId, 'trace-abc')
    assert.equal(spans[0].spanId, 'run-run-1')
    assert.equal(spans[0].status.code, 'STATUS_CODE_OK')
    assert.equal(spans[1].parentSpanId, 'run-run-1')
    assert.equal(spans[1].name, 'personal-agent.tool_call')
    const serialized = JSON.stringify(payload)
    assert.ok(!serialized.includes('sk-should-not-export'))
    assert.ok(!serialized.includes('7:30 起床'))
    assert.ok(!serialized.includes('机密摘要'))
    assert.ok(serialized.includes('deadbeef'))
    assert.equal(buildOtlpPayload({ eventStore: store, runId: 'missing' }), null)
  } finally {
    store.close()
  }
})

test('OTLP 导出端：追加 /v1/traces 并默认拒绝私网地址', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200 }
  }
  const payload = { resourceSpans: [] }
  const result = await postOtlpTraces({
    endpoint: 'https://collector.example.com/otlp',
    payload,
    fetchImpl,
    resolveHost: async () => [{ address: '93.184.216.34' }],
  })
  assert.deepEqual(result, { ok: true, status: 200 })
  assert.equal(calls[0].url, 'https://collector.example.com/otlp/v1/traces')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(JSON.parse(calls[0].init.body).resourceSpans.length, 0)

  await assert.rejects(
    () => postOtlpTraces({
      endpoint: 'http://127.0.0.1:4318',
      payload,
      fetchImpl,
      resolveHost: async () => [{ address: '127.0.0.1' }],
    }),
    (error) => error.code === 'webhook-requires-https' || error.code === 'blocked-webhook-address',
  )
  const local = await postOtlpTraces({ endpoint: 'http://127.0.0.1:4318', payload, fetchImpl, allowLocal: true })
  assert.equal(local.ok, true)
  await assert.rejects(
    () => postOtlpTraces({ endpoint: 'ftp://127.0.0.1:4318', payload, fetchImpl, allowLocal: true }),
    (error) => error.code === 'invalid-otlp-endpoint',
  )
  await assert.rejects(
    () => postOtlpTraces({ endpoint: 'https://collector.example.com', payload, fetchImpl: null, resolveHost: async () => [{ address: '93.184.216.34' }] }),
    (error) => error.code === 'fetch-unavailable',
  )
  await assert.rejects(
    () => postOtlpTraces({ endpoint: 'https://collector.example.com/otlp', payload, fetchImpl: async () => ({ ok: false, status: 503 }), resolveHost: async () => [{ address: '93.184.216.34' }] }),
    (error) => error.code === 'otlp-export-failed',
  )
  await assert.rejects(
    () => postOtlpTraces({ endpoint: 'https://collector.example.com/otlp', payload, fetchImpl: async () => { throw new Error('socket closed') }, resolveHost: async () => [{ address: '93.184.216.34' }] }),
    (error) => error.code === 'otlp-request-failed',
  )
})

test('OTLP 轨迹导出：关联决策 span 且不复制正文', () => {
  assert.throws(() => buildOtlpPayload({ eventStore: null, runId: 'run-9' }), (error) => error.code === 'trace-store-required')
  const store = createEventStore({ now: () => 1_000_000 })
  try {
    store.recordDecision({
      event: 'notification_posted',
      sourceId: 'phone',
      eventId: 'evt-9',
      ruleId: 'rule-9',
      outcome: 'executed',
      detail: { runId: 'run-9', reason: 'matched' },
      at: 1_000_100,
    })
    store.startRun({
      runId: 'run-9', jobId: 'job-9', ruleId: 'rule-9',
      eventSourceId: 'phone', eventId: 'evt-9', mode: 'execute', traceId: 'trace-9',
    })
    store.finishRun('run-9', { status: 'succeeded', inputTokens: 8, outputTokens: 4, latencyMs: 120 })
    const payload = buildOtlpPayload({ eventStore: store, runId: 'run-9', serviceName: 'custom-svc' })
    const spans = payload.resourceSpans[0].scopeSpans[0].spans
    assert.equal(spans.length, 2)
    assert.equal(spans[1].name, 'personal-agent.decision')
    assert.equal(spans[1].parentSpanId, 'run-run-9')
    assert.equal(payload.resourceSpans[0].resource.attributes[0].value.stringValue, 'custom-svc')
  } finally {
    store.close()
  }
})
