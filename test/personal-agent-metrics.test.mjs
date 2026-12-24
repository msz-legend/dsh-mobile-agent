// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { aggregateRuns, costBreakdown, estimateRunCostUsd, groupRuns, normalizePricing, summarizeApprovals, summarizeDecisions, summarizeEvents } from '../lib/personal-agent/metrics.js'

test('空账本：成功率为未知，分位为空', () => {
  assert.deepEqual(aggregateRuns([]), {
    runs: 0,
    succeeded: 0,
    failed: 0,
    unfinished: 0,
    successRate: null,
    p50Ms: null,
    p95Ms: null,
    modelP50Ms: null,
    modelP95Ms: null,
    inputTokens: 0,
    outputTokens: 0,
  })
})

test('混合状态：成功率只算已结束的 run，token 与耗时求和', () => {
  const metrics = aggregateRuns([
    { status: 'succeeded', startedAt: 100, finishedAt: 200, inputTokens: 10, outputTokens: 4 },
    { status: 'succeeded', startedAt: 100, finishedAt: 400, inputTokens: 6, outputTokens: 2, latencyMs: 80 },
    { status: 'failed', startedAt: 100, finishedAt: 300, inputTokens: 2, outputTokens: 0 },
    { status: 'running', startedAt: 100, inputTokens: 1 },
  ])
  assert.equal(metrics.runs, 4)
  assert.equal(metrics.succeeded, 2)
  assert.equal(metrics.failed, 1)
  assert.equal(metrics.unfinished, 1)
  assert.equal(metrics.successRate, 0.667)
  assert.equal(metrics.p50Ms, 200)
  assert.equal(metrics.p95Ms, 300)
  assert.equal(metrics.modelP50Ms, 80)
  assert.equal(metrics.modelP95Ms, 80)
  assert.equal(metrics.inputTokens, 19)
  assert.equal(metrics.outputTokens, 6)
})

test('单个耗时：p50 与 p95 都取该值', () => {
  const metrics = aggregateRuns([{ status: 'failed', startedAt: 10, finishedAt: 30 }])
  assert.equal(metrics.p50Ms, 20)
  assert.equal(metrics.p95Ms, 20)
})

test('按规则与模型分组：各组独立聚合', () => {
  const runs = [
    { ruleId: 'r1', model: 'm1', status: 'succeeded', startedAt: 0, finishedAt: 10, inputTokens: 2, outputTokens: 1 },
    { ruleId: 'r1', model: 'm1', status: 'failed', startedAt: 0, finishedAt: 20, inputTokens: 1, outputTokens: 1 },
    { ruleId: 'r2', model: 'm2', status: 'succeeded', startedAt: 0, finishedAt: 5, inputTokens: 4, outputTokens: 2 },
  ]
  const byRule = groupRuns(runs, (run) => run.ruleId).map((group) => [group.key, group.runs, group.inputTokens]).sort()
  assert.deepEqual(byRule, [['r1', 2, 3], ['r2', 1, 4]])
  assert.equal(groupRuns(runs, (run) => run.model).length, 2)
  assert.equal(groupRuns([{ ruleId: null }], (run) => run.ruleId)[0].key, 'unknown')
})

test('成本估算：按用户牌价统计模型与规则成本，未配置不猜测', () => {
  const pricing = normalizePricing([
    { provider: 'openai', model: 'm1', inputPerMillion: 2, outputPerMillion: 8 },
    { model: 'm2', inputPerMillion: 1, outputPerMillion: 1 },
  ])
  assert.equal(estimateRunCostUsd({ provider: 'openai', model: 'm1', inputTokens: 1000, outputTokens: 500 }, pricing), 0.006)
  assert.equal(estimateRunCostUsd({ provider: 'other', model: 'unknown', inputTokens: 1000 }, pricing), null)

  const result = costBreakdown([
    { provider: 'openai', model: 'm1', ruleId: 'r1', inputTokens: 1000, outputTokens: 500 },
    { provider: 'other', model: 'm2', ruleId: 'r2', inputTokens: 1000, outputTokens: 0 },
    { provider: 'other', model: 'unknown', ruleId: 'r3', inputTokens: 1000 },
  ], pricing)
  assert.equal(result.pricedRuns, 2)
  assert.equal(result.pricingConfigured, true)
  assert.equal(result.unpricedRuns, 1)
  assert.equal(result.totalUsd, 0.007)
  assert.deepEqual(result.byModel.map((item) => item.key), ['openai/m1', 'other/m2'])
  assert.equal(result.byRule.find((item) => item.key === 'r1').costUsd, 0.006)
  const unpriced = costBreakdown([{ model: 'm1', inputTokens: 100 }], {})
  assert.equal(unpriced.totalUsd, 0)
  assert.equal(unpriced.pricingConfigured, false)
})

test('事件摘要：到达延迟分位与类型分布', () => {
  const summary = summarizeEvents([
    { type: 'notification_posted', occurredAt: 100, receivedAt: 160 },
    { type: 'notification_posted', occurredAt: 100, receivedAt: 120 },
    { type: 'screen_state', occurredAt: 200, receivedAt: 200 },
    { type: 'webhook', receivedAt: 300 },
  ])
  assert.equal(summary.events, 4)
  assert.deepEqual(summary.byType, { notification_posted: 2, screen_state: 1, webhook: 1 })
  assert.equal(summary.p50ArrivalMs, 20)
  assert.equal(summary.p95ArrivalMs, 60)
})

test('决策与审批摘要：分布、最常见原因与通过率', () => {
  const decisions = summarizeDecisions([
    { outcome: 'notified', reason: null },
    { outcome: 'executed', reason: null },
    { outcome: 'blocked', reason: 'c3-always-denied' },
    { outcome: 'blocked', reason: 'c3-always-denied' },
  ])
  assert.equal(decisions.decisions, 4)
  assert.deepEqual(decisions.byOutcome, { notified: 1, executed: 1, blocked: 2 })
  assert.deepEqual(decisions.topReasons, [{ reason: 'c3-always-denied', count: 2 }])

  const approvals = summarizeApprovals([
    { status: 'approved', requestedAt: 1000, decidedAt: 1500 },
    { status: 'approved', requestedAt: 1000, decidedAt: 3000 },
    { status: 'denied', requestedAt: 2000, decidedAt: 2500 },
    { status: 'pending', requestedAt: 1000, decidedAt: null },
  ])
  assert.deepEqual(approvals.byStatus, { approved: 2, denied: 1, pending: 1 })
  assert.equal(approvals.approvalRate, 0.667)
  // 等待时长只算已决审批：500、500、2000 排序后的 p50 是 500，p95 是 2000。
  assert.equal(approvals.waitP50Ms, 500)
  assert.equal(approvals.waitP95Ms, 2000)
  assert.equal(summarizeApprovals([]).approvalRate, null)
  assert.equal(summarizeApprovals([]).waitP50Ms, null)
})
