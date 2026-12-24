// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * OTLP/JSON 轨迹导出（PRD M8-F1）。
 *
 * 把 SQLite 中的 Run Ledger 与决策记录转换为 OpenTelemetry resourceSpans 形态，
 * 供外部追踪系统或诊断工具消费。只导出元数据与摘要：不复制事件正文、prompt、
 * 模型输出、工具参数或凭据；时间统一转成纳秒字符串（OTLP/JSON 约定）。
 */

import { assertPublicUrl } from './outbound-webhook.js'

const toNano = (ms) => String(Math.max(0, Math.floor(Number(ms) || 0)) * 1_000_000)
const attr = (key, value) => {
  if (value === undefined || value === null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) return { key, value: { doubleValue: value } }
  if (typeof value === 'boolean') return { key, value: { boolValue: value } }
  return { key, value: { stringValue: String(value).slice(0, 300) } }
}
const attributes = (pairs) => pairs.map(([key, value]) => attr(key, value)).filter((item) => item !== null)
const spanId = (prefix, value) => `${prefix}-${String(value).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || '0'}`

/** 从 Run Ledger 构造 OTLP/JSON 的 resourceSpans 文档。 */
export function buildOtlpPayload({ eventStore, runId, serviceName = 'dsh-personal-agent' }) {
  if (!eventStore || typeof eventStore.getRun !== 'function') {
    throw Object.assign(new Error('eventStore with getRun is required'), { code: 'trace-store-required' })
  }
  const run = eventStore.getRun(runId)
  if (run === null) return null
  const traceId = run.traceId || run.runId
  const rootSpanId = spanId('run', run.runId)
  const rootStart = run.startedAt
  const rootEnd = Number.isFinite(run.finishedAt) ? run.finishedAt : rootStart + (run.latencyMs ?? 0)
  const spans = [{
    traceId,
    spanId: rootSpanId,
    name: 'personal-agent.run',
    startTimeUnixNano: toNano(rootStart),
    endTimeUnixNano: toNano(rootEnd),
    attributes: attributes([
      ['run.id', run.runId],
      ['job.id', run.jobId],
      ['rule.id', run.ruleId],
      ['event.source_id', run.eventSourceId],
      ['event.id', run.eventId],
      ['run.mode', run.mode],
      ['run.status', run.status],
      ['run.backend', run.backend],
      ['gen_ai.provider.name', run.provider],
      ['gen_ai.request.model', run.model],
      ['gen_ai.usage.input_tokens', run.inputTokens],
      ['gen_ai.usage.output_tokens', run.outputTokens],
      ['run.latency_ms', run.latencyMs],
      ['run.error_code', run.errorCode],
    ]),
    status: { code: run.status === 'failed' ? 'STATUS_CODE_ERROR' : 'STATUS_CODE_OK' },
  }]

  const safeDetail = (detail) => {
    if (detail === null || typeof detail !== 'object') return []
    // 只取白名单字段，避免任何正文/参数/凭据随步骤外泄。
    const keys = [
      'kind', 'name', 'action', 'tool', 'provider', 'model', 'status', 'decision', 'reason',
      'inputTokens', 'outputTokens', 'latencyMs', 'argsDigest', 'resultDigest', 'errorCode',
      'eventSourceId', 'eventId', 'sourceKind', 'profileKeys', 'episodeIds', 'skillId',
    ]
    return keys.map((key) => [key, detail[key]])
  }

  for (const step of eventStore.listRunSteps(run.runId) ?? []) {
    const detail = step.detail ?? {}
    const stepStart = step.at
    const stepEnd = step.at + (Number.isFinite(detail.latencyMs) ? detail.latencyMs : 0)
    const name = detail.name ?? detail.action ?? detail.tool ?? step.kind
    spans.push({
      traceId,
      spanId: spanId('step', `${run.runId}-${step.seq}`),
      parentSpanId: rootSpanId,
      name: `personal-agent.${step.kind}`,
      startTimeUnixNano: toNano(stepStart),
      endTimeUnixNano: toNano(stepEnd),
      attributes: attributes([
        ['step.seq', step.seq],
        ['step.kind', step.kind],
        ['step.name', name],
        ...safeDetail(detail),
      ]),
      status: { code: detail.errorCode ? 'STATUS_CODE_ERROR' : 'STATUS_CODE_OK' },
    })
  }

  for (const decision of eventStore.listDecisions({ limit: 200 }) ?? []) {
    const belongsToRun = decision.detail?.runId === run.runId
      || (run.eventId !== null && run.eventId !== undefined
        && decision.sourceId === run.eventSourceId && decision.eventId === run.eventId)
    if (!belongsToRun) continue
    spans.push({
      traceId,
      spanId: spanId('decision', `${run.runId}-${decision.at}-${decision.ruleId}`),
      parentSpanId: rootSpanId,
      name: 'personal-agent.decision',
      startTimeUnixNano: toNano(decision.at),
      endTimeUnixNano: toNano(decision.at),
      attributes: attributes([
        ['rule.id', decision.ruleId],
        ['decision.outcome', decision.outcome],
        ['decision.event', decision.event],
        ['decision.reason', decision.detail?.reason],
      ]),
      status: { code: 'STATUS_CODE_OK' },
    })
  }

  return {
    resourceSpans: [{
      resource: { attributes: attributes([['service.name', serviceName]]) },
      scopeSpans: [{ scope: { name: 'dsh-personal-agent' }, spans }],
    }],
  }
}

/** 将轨迹导出到 OTLP/HTTP 端点，默认拒绝本机与私网地址（防 SSRF）。 */
export async function postOtlpTraces({
  endpoint,
  payload,
  fetchImpl = globalThis.fetch,
  headers = {},
  timeoutMs = 5_000,
  allowLocal = false,
  resolveHost = null,
}) {
  if (!allowLocal) {
    await assertPublicUrl(endpoint, { resolveHost })
  } else if (typeof endpoint !== 'string' || !/^https?:\/\//i.test(endpoint)) {
    throw Object.assign(new Error('invalid-otlp-endpoint'), { code: 'invalid-otlp-endpoint' })
  }
  if (typeof fetchImpl !== 'function') {
    throw Object.assign(new Error('fetch-unavailable'), { code: 'fetch-unavailable' })
  }
  const url = endpoint.endsWith('/v1/traces') ? endpoint : `${endpoint.replace(/\/$/, '')}/v1/traces`
  const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      redirect: 'error',
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response || response.ok !== true) {
      throw Object.assign(new Error(`otlp-http-${response?.status ?? 'error'}`), { code: 'otlp-export-failed' })
    }
    return { ok: true, status: response.status }
  } catch (error) {
    if (error?.code === 'otlp-export-failed') throw error
    throw Object.assign(new Error(`otlp-request-failed: ${error?.message ?? error}`), { code: 'otlp-request-failed' })
  }
}
