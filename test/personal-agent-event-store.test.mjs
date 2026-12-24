// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 持久化事件存储的用例：幂等、投递/重试/DLQ、决策、保留期与敏感字段最小化。
 * 全部用内存 SQLite，除持久化用例用临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { createEventStore, sanitizePayloadForStorage } from '../lib/personal-agent/event-store.js'

const envelope = (overrides = {}) => ({
  schemaVersion: 2,
  event: 'notification_posted',
  sourceId: 'device-1',
  eventId: 'event-1',
  occurredAt: 100,
  receivedAt: 200,
  payload: { packageName: 'com.example.app', channel: 'messages' },
  ...overrides,
})

test('appendEvent 幂等：(sourceId,eventId) 重复只落一行', () => {
  const store = createEventStore({ now: () => 1000 })
  try {
    const first = store.appendEvent(envelope())
    assert.equal(first.accepted, true)
    assert.equal(first.duplicate, false)
    const second = store.appendEvent(envelope({ payload: { packageName: 'com.example.app' } }))
    assert.equal(second.accepted, true)
    assert.equal(second.duplicate, true)
    assert.equal(store.stats().events, 1)

    assert.equal(store.appendEvent(envelope({ sourceId: 'device-2' })).duplicate, false)
    assert.equal(store.stats().events, 2)

    assert.equal(store.appendEvent(null).error, 'event-must-be-object')
    assert.equal(store.appendEvent(envelope({ sourceId: '' })).error, 'invalid-source-id')
    assert.equal(store.appendEvent(envelope({ eventId: '' })).error, 'invalid-event-id')
    assert.equal(store.appendEvent(envelope({ event: '' })).error, 'invalid-event-type')
  } finally {
    store.close()
  }
})

test('投递：按消费者登记、claim 可投递事件、成功后不再返回', () => {
  const store = createEventStore({ now: () => 5000 })
  try {
    store.appendEvent(envelope({ eventId: 'e-1' }), { consumers: ['rule-engine'] })
    store.appendEvent(envelope({ eventId: 'e-2' }), { consumers: ['rule-engine'] })
    store.appendEvent(envelope({ eventId: 'e-3' }), { consumers: ['memory'] })

    const claimed = store.claimDeliveries('rule-engine', 10)
    assert.deepEqual(claimed.map((item) => item.eventId), ['e-1', 'e-2'])
    assert.equal(claimed[0].attempts, 0)

    assert.equal(store.completeDelivery('device-1', 'e-1', 'rule-engine'), true)
    assert.deepEqual(store.claimDeliveries('rule-engine', 10).map((item) => item.eventId), ['e-2'])
    assert.equal(store.claimDeliveries('memory', 10).length, 1)
    assert.equal(store.claimDeliveries('unknown-consumer', 10).length, 0)
  } finally {
    store.close()
  }
})

test('投递失败：退避重试，超过上限进 DLQ，可重放', () => {
  let now = 10_000
  const store = createEventStore({ now: () => now, maxDeliveryAttempts: 2 })
  try {
    store.appendEvent(envelope(), { consumers: ['rule-engine'] })

    const first = store.failDelivery('device-1', 'event-1', 'rule-engine', 'boom', { backoffMs: 1000 })
    assert.equal(first.status, 'retrying')
    assert.equal(first.attempts, 1)
    assert.equal(first.nextRetryAt, now + 1000)
    // 退避未到期：不可 claim。
    assert.equal(store.claimDeliveries('rule-engine', 10).length, 0)

    now += 1000
    assert.equal(store.claimDeliveries('rule-engine', 10).length, 1)
    const second = store.failDelivery('device-1', 'event-1', 'rule-engine', 'boom again')
    assert.equal(second.status, 'dead')
    assert.equal(store.stats().deadDeliveries, 1)
    assert.equal(store.claimDeliveries('rule-engine', 10).length, 0)

    assert.equal(store.replayDeadLetters('rule-engine'), 1)
    assert.equal(store.claimDeliveries('rule-engine', 10).length, 1)
  } finally {
    store.close()
  }
})

test('决策：持久化并可倒序查询，非法决策被拒绝', () => {
  const store = createEventStore({ now: () => 1000 })
  try {
    assert.equal(store.recordDecision({ ruleId: 'r1', outcome: 'notified', sourceId: 'device-1', eventId: 'e1' }).recorded, true)
    assert.equal(store.recordDecision({ ruleId: 'r1', outcome: 'throttled', reason: 'cooldown', mode: 'shadow' }).recorded, true)
    assert.equal(store.recordDecision({ ruleId: 'r2', outcome: 'executed', detail: { steps: 2 } }).recorded, true)
    assert.equal(store.recordDecision({ ruleId: '', outcome: 'x' }).error, 'invalid-decision')
    assert.equal(store.recordDecision({ ruleId: 'r1' }).error, 'invalid-decision')

    const all = store.listDecisions({ limit: 10 })
    assert.deepEqual(all.map((item) => item.outcome), ['executed', 'throttled', 'notified'])
    const r1 = store.listDecisions({ ruleId: 'r1', limit: 10 })
    assert.equal(r1.length, 2)
    assert.equal(r1[0].mode, 'shadow')
    // 结果与时间过滤可组合，用于决策解释 UI。
    assert.deepEqual(store.listDecisions({ outcome: 'throttled', limit: 10 }).map((item) => item.ruleId), ['r1'])
    assert.deepEqual(store.listDecisions({ ruleId: 'r1', outcome: 'notified', limit: 10 }).map((item) => item.outcome), ['notified'])
    const latestAt = Math.max(...all.map((item) => item.at))
    assert.equal(store.listDecisions({ since: 0, limit: 10 }).length, 3)
    assert.equal(store.listDecisions({ since: latestAt + 1, limit: 10 }).length, 0)
  } finally {
    store.close()
  }
})

test('查询：listEvents 按接收时间倒序、支持 since 与 limit', () => {
  const store = createEventStore({ now: () => 0 })
  try {
    store.appendEvent(envelope({ eventId: 'a', receivedAt: 100 }))
    store.appendEvent(envelope({ eventId: 'b', receivedAt: 300 }))
    store.appendEvent(envelope({ eventId: 'c', receivedAt: 200 }))
    assert.deepEqual(store.listEvents().map((item) => item.eventId), ['b', 'c', 'a'])
    assert.deepEqual(store.listEvents({ since: 200 }).map((item) => item.eventId), ['b', 'c'])
    assert.deepEqual(store.listEvents({ limit: 1 }).map((item) => item.eventId), ['b'])
    assert.equal(store.listEvents({ type: 'notification_posted' }).length, 3)
    assert.deepEqual(store.listEvents({ type: 'screen_state' }), [])
  } finally {
    store.close()
  }
})

test('保留期与容量清理：过期事件/决策删除，超容量淘汰最旧事件', () => {
  let now = 1_000_000
  const store = createEventStore({ now: () => now, retentionMs: 1000, maxEvents: 2 })
  try {
    store.appendEvent(envelope({ eventId: 'old', receivedAt: now - 5000 }), { consumers: ['rule-engine'] })
    store.appendEvent(envelope({ eventId: 'new-1', receivedAt: now - 100 }))
    store.appendEvent(envelope({ eventId: 'new-2', receivedAt: now - 50 }))
    store.recordDecision({ ruleId: 'r1', outcome: 'notified' })

    now += 2000 // 决策也过期；new-1/new-2 过期；容量已不超
    const pruned = store.prune()
    assert.ok(pruned.events >= 1)
    assert.equal(store.stats().events, 0)
    assert.equal(store.stats().decisions, 0)

    store.appendEvent(envelope({ eventId: 'x1', receivedAt: now }))
    store.appendEvent(envelope({ eventId: 'x2', receivedAt: now }))
    store.appendEvent(envelope({ eventId: 'x3', receivedAt: now }))
    const overflow = store.prune()
    assert.equal(overflow.events, 1)
    assert.deepEqual(store.listEvents().map((item) => item.eventId).sort(), ['x2', 'x3'])
  } finally {
    store.close()
  }
})

test('敏感最小化：sensitive 事件不存标题/正文，凭据类键一律剔除', () => {
  assert.equal(
    sanitizePayloadForStorage({ packageName: 'p', title: '验证码', text: '123456', token: 'abc' }, 'sensitive'),
    JSON.stringify({ packageName: 'p' }),
  )
  assert.equal(
    sanitizePayloadForStorage({ packageName: 'p', title: 'hi', access_token: 't', Authorization: 'Bearer x' }, 'content'),
    JSON.stringify({ packageName: 'p', title: 'hi' }),
  )

  const store = createEventStore({ now: () => 0 })
  try {
    store.appendEvent(envelope({ privacyClass: 'sensitive', payload: { packageName: 'p', title: 'SECRET', text: 'SECRET' } }))
    const [stored] = store.listEvents()
    assert.equal(stored.privacyClass, 'sensitive')
    assert.equal(stored.payload.title, undefined)
    assert.equal(stored.payload.text, undefined)
  } finally {
    store.close()
  }
})

test('持久化：关闭后用同一文件重开，事件与决策仍在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-event-store-'))
  const filePath = join(dir, 'events.sqlite')
  try {
    const first = createEventStore({ filePath, now: () => 100 })
    first.appendEvent(envelope())
    first.recordDecision({ ruleId: 'r1', outcome: 'notified' })
    first.close()

    const second = createEventStore({ filePath, now: () => 200 })
    assert.equal(second.stats().events, 1)
    assert.equal(second.stats().decisions, 1)
    assert.equal(second.stats().schemaVersion, 1)
    second.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('任务队列：认领、成功、失败退避与死信重放', () => {
  let clock = 1000
  const store = createEventStore({ now: () => clock })
  try {
    const queued = store.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'hi', token: 'SECRET' } })
    assert.equal(queued.queued, true)
    // 凭据字段不落库。
    assert.equal(store.listJobs()[0].payload.token, undefined)

    const job = store.claimJob('w1')
    assert.equal(job.id, queued.id)
    assert.equal(job.attempts, 1)
    assert.equal(store.claimJob('w2'), null)
    assert.equal(store.completeJob(job.id, { ok: true }), true)
    assert.equal(store.listJobs({ status: 'succeeded' })[0].result.ok, true)

    const failing = store.enqueueJob({ jobType: 'agent-run', payload: {}, maxAttempts: 2 })
    const first = store.claimJob('w1')
    assert.equal(first.id, failing.id)
    clock += 10
    const retry = store.failJob(first.id, { errorCode: 'llm-failed', backoffMs: 100 })
    assert.equal(retry.status, 'queued')
    assert.equal(store.claimJob('w1'), null, 'backoff not elapsed yet')
    clock = retry.nextRunAt
    const second = store.claimJob('w1')
    assert.equal(second.attempts, 2)
    const dead = store.failJob(second.id, { errorCode: 'llm-failed' })
    assert.equal(dead.status, 'dead')
    assert.equal(store.replayJob(second.id), true)
    assert.equal(store.claimJob('w1').attempts, 1)
  } finally {
    store.close()
  }
})

test('Run Ledger：开始、步骤、结束与 token 账', () => {
  const store = createEventStore({ now: () => 500 })
  try {
    assert.equal(store.startRun({ runId: 'run-1', ruleId: 'r1', mode: 'execute' }).started, true)
    assert.equal(store.appendRunStep('run-1', { kind: 'llm', detail: { model: 'm' } }), true)
    assert.equal(
      store.finishRun('run-1', { status: 'succeeded', provider: 'p', model: 'm', inputTokens: 10, outputTokens: 4, outputSummary: 'done' }),
      true,
    )
    // 已结束的 run 不能再改。
    assert.equal(store.finishRun('run-1', { status: 'failed' }), false)
    const [run] = store.listRuns()
    assert.equal(run.status, 'succeeded')
    assert.equal(run.inputTokens, 10)
    assert.equal(run.outputTokens, 4)
    assert.equal(run.finishedAt, 500)
    assert.equal(store.listRuns({ ruleId: 'r1' }).length, 1)
    assert.equal(store.listRuns({ ruleId: 'other' }).length, 0)
    assert.equal(store.listRuns({ status: 'failed' }).length, 0)
    assert.equal(store.stats().runs, 1)
  } finally {
    store.close()
  }
})

test('设置项与用量汇总：kill switch 持久化、按时间窗统计 token', () => {
  let clock = 1000
  const store = createEventStore({ now: () => clock })
  try {
    assert.equal(store.getSetting('kill_switch'), null)
    store.setSetting('kill_switch', '1')
    assert.equal(store.getSetting('kill_switch'), '1')

    store.startRun({ runId: 'run-1', mode: 'execute' })
    clock = 2000
    store.finishRun('run-1', { status: 'succeeded', inputTokens: 30, outputTokens: 5 })
    clock = 3000
    store.startRun({ runId: 'run-2', mode: 'execute' })
    store.finishRun('run-2', { status: 'failed', inputTokens: 10, outputTokens: 2 })

    const since = store.usageSince(1500)
    assert.deepEqual(since, { runs: 1, inputTokens: 10, outputTokens: 2 })
    assert.deepEqual(store.usageSince(0), { runs: 2, inputTokens: 40, outputTokens: 7 })
  } finally {
    store.close()
  }
})

test('审计哈希链：追加、校验、篡改可检测', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audit-'))
  const filePath = join(dir, 'audit.sqlite')
  try {
    let clock = 1000
    const store = createEventStore({ filePath, now: () => clock++ })
    const first = store.appendAudit({ actor: 'rule', ruleId: 'r1', runId: 'run-1', stepId: 0, action: 'tap', argsDigest: 'a1', decision: 'require-approval' })
    const second = store.appendAudit({ actor: 'user', runId: 'run-1', stepId: 0, action: 'tap', decision: 'allow', approver: 'user' })
    const third = store.appendAudit({ actor: 'executor', runId: 'run-1', stepId: 0, action: 'tap', decision: 'executed', detail: { postcondition: 'ok' } })
    assert.equal(first.seq, 1)
    assert.equal(second.seq, 2)
    assert.equal(third.seq, 3)
    assert.notEqual(first.hash, second.hash)
    assert.deepEqual(store.verifyAudit(), { ok: true, entries: 3, brokenAt: null })
    assert.equal(store.listAudit({ limit: 1 })[0].seq, 3)
    store.close()

    // 模拟有人直接改库：第 2 条的结论被改成 allow。
    const raw = new DatabaseSync(filePath)
    raw.prepare("UPDATE audit_log SET decision = 'tampered' WHERE seq = 2").run()
    raw.close()

    const reopened = createEventStore({ filePath })
    const verdict = reopened.verifyAudit()
    assert.equal(verdict.ok, false)
    assert.equal(verdict.brokenAt, 2)
    reopened.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('recoverInterrupted：重启后在途 run 与 job 按失败收尾，占位默认保留', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-recover-'))
  const file = join(dir, 'store.sqlite')
  try {
    const first = createEventStore({ filePath: file })
    const job = first.enqueueJob({ jobType: 'agent-run', payload: { ruleId: 'r1' } })
    first.claimJob('worker-1')
    first.startRun({ runId: 'run-x', jobId: job.id, ruleId: 'r1', mode: 'execute' })
    first.claimInvocation({ idempotencyKey: 'k-read', runId: 'run-x', stepId: 1, action: 'get_ui_tree', argsDigest: 'd1' })
    first.claimInvocation({ idempotencyKey: 'k-write', runId: 'run-x', stepId: 2, action: 'tap', argsDigest: 'd2' })
    first.close()

    const second = createEventStore({ filePath: file })
    assert.deepEqual(second.recoverInterrupted(), { runs: 1, jobs: 1, approvals: 0, released: 0 })
    assert.equal(second.listRuns()[0].status, 'failed')
    assert.equal(second.listJobs({ status: 'failed' }).length, 1)
    // 默认保留占位：宁可失败也不重复副作用。
    assert.equal(second.claimInvocation({ idempotencyKey: 'k-write', runId: 'run-x', stepId: 2, action: 'tap', argsDigest: 'd2' }).claimed, false)
    // 调用方声明可安全重放（只读）后，只释放对应的占位。
    assert.deepEqual(second.recoverInterrupted('interrupted-by-restart', { isReplayable: (action) => action === 'get_ui_tree' }), {
      runs: 0,
      jobs: 0,
      approvals: 0,
      released: 1,
    })
    assert.equal(second.claimInvocation({ idempotencyKey: 'k-read', runId: 'run-x', stepId: 1, action: 'get_ui_tree', argsDigest: 'd1' }).claimed, true)
    assert.equal(second.claimInvocation({ idempotencyKey: 'k-write', runId: 'run-x', stepId: 2, action: 'tap', argsDigest: 'd2' }).claimed, false)
    second.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('容量清理不淘汰仍有未完成投递的事件', () => {
  const store = createEventStore({ now: () => 1000, maxEvents: 2 })
  try {
    store.appendEvent(envelope({ eventId: 'pending-1' }), { consumers: ['rule-engine'] })
    store.appendEvent(envelope({ eventId: 'done-1' }))
    store.appendEvent(envelope({ eventId: 'done-2' }))
    store.prune()
    const ids = store.listEvents().map((item) => item.eventId).sort()
    assert.deepEqual(ids, ['done-2', 'pending-1'])
  } finally {
    store.close()
  }
})

test('审批账本：请求、结算、查询与重启收尾', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-approvals-'))
  const file = join(dir, 'store.sqlite')
  try {
    const first = createEventStore({ filePath: file })
    const id = first.requestApproval({ runId: 'run-a', stepId: 1, action: 'tap', argsDigest: 'd1', fingerprint: 'f1', risk: 'write' })
    const pending = first.listApprovals({ status: 'pending' })
    assert.equal(pending.length, 1)
    assert.equal(pending[0].fingerprint, 'f1')
    assert.equal(pending[0].risk, 'write')
    assert.equal(first.listApprovals({ status: 'pending' })[0].risk, 'write', '风险级别落库并可查询')
    assert.equal(first.settleApproval(id, { status: 'settled', detail: { ok: true } }), true)
    assert.equal(first.settleApproval(id, { status: 'settled' }), false, '已结算不可重复结算')
    first.requestApproval({ runId: 'run-b', stepId: 2, action: 'swipe', argsDigest: 'd2', fingerprint: 'f2' })
    first.close()

    const second = createEventStore({ filePath: file })
    assert.equal(second.recoverInterrupted().approvals, 1)
    const lost = second.listApprovals({ status: 'lost' })
    assert.equal(lost.length, 1)
    assert.equal(lost[0].detail.reason, 'interrupted-by-restart')
    second.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('审批记录按保留期清理，未结算的保留', async () => {
  let clock = 10_000
  const store = createEventStore({ filePath: ':memory:', now: () => clock, retentionMs: 1_000 })
  const settledId = store.requestApproval({ runId: 'run-a', stepId: 1, action: 'tap', argsDigest: 'd1', fingerprint: 'f1' })
  store.settleApproval(settledId, { status: 'settled' })
  store.requestApproval({ runId: 'run-b', stepId: 2, action: 'swipe', argsDigest: 'd2', fingerprint: 'f2' })

  clock = 20_000
  assert.equal(store.prune().approvals, 1)
  const kept = store.listApprovals()
  assert.equal(kept.length, 1)
  assert.equal(kept[0].status, 'pending')
  store.close()
})

test('latestEvents：每类事件只取最新一条', () => {
  const store = createEventStore({ now: () => 1000 })
  try {
    store.appendEvent(envelope({ eventId: 'n1', receivedAt: 100, payload: { title: 'old' } }))
    store.appendEvent(envelope({ eventId: 's1', event: 'screen_state', receivedAt: 200, payload: { state: 'on' } }))
    store.appendEvent(envelope({ eventId: 'n2', receivedAt: 300, payload: { title: 'new' } }))

    const latest = store.latestEvents(['notification_posted', 'screen_state', 'missing'])
    assert.equal(latest.length, 2)
    assert.equal(latest[0].payload.title, 'new')
    assert.equal(latest[0].receivedAt, 300)
    assert.equal(latest[1].payload.state, 'on')
    assert.deepEqual(store.latestEvents([]), [])
  } finally {
    store.close()
  }
})

test('取消任务：排队与运行中都不再被认领或覆盖', () => {
  const store = createEventStore({ now: () => 1_000 })
  try {
    const queued = store.enqueueJob({ jobType: 'demo' })
    assert.equal(store.cancelJob(queued.id).status, 'cancelled')
    assert.equal(store.claimJob('w1'), null)

    const running = store.enqueueJob({ jobType: 'demo' })
    assert.equal(store.claimJob('w1').id, running.id)
    assert.equal(store.cancelJob(running.id).status, 'cancelled')
    assert.equal(store.completeJob(running.id, { ok: true }), false)
    assert.equal(store.failJob(running.id, { errorCode: 'boom' }).status, 'cancelled')
    assert.equal(store.cancelJob(9999).status, 'not-cancellable')
  } finally {
    store.close()
  }
})

test('幂等调用记录按保留期清理，清理后可重新占位', () => {
  let clock = 10_000
  const store = createEventStore({ filePath: ':memory:', now: () => clock, retentionMs: 1_000 })
  try {
    assert.equal(store.claimInvocation({ idempotencyKey: 'k1', runId: 'r1', stepId: 0, action: 'tap', argsDigest: 'd1' }).claimed, true)
    store.completeInvocation('k1', { status: 'succeeded', result: { ok: true } })
    assert.equal(store.claimInvocation({ idempotencyKey: 'k1', runId: 'r1', stepId: 0, action: 'tap', argsDigest: 'd1' }).claimed, false)

    clock = 20_000
    assert.equal(store.prune().invocations, 1)
    assert.equal(store.claimInvocation({ idempotencyKey: 'k1', runId: 'r1', stepId: 0, action: 'tap', argsDigest: 'd1' }).claimed, true)
  } finally {
    store.close()
  }
})
