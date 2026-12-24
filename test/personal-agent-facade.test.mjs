// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 门面层的运维接口：停机开关、规则启停、试算与健康摘要。
 * 用真实 SQLite 事件库，通知只做收集。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

async function withFacade(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-facade-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
  })
  try {
    const added = await agent.upsertRule({
      id: 'r1',
      trigger: { event: 'screen_state' },
      action: { type: 'notify', title: 't', body: 'b' },
      cooldownMs: 0,
      mode: 'execute',
    })
    assert.equal(added.ok, true)
    await run({ agent, eventStore })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('kill switch 阻止动作并可恢复，健康摘要随之变化', async () => {
  await withFacade(async ({ agent }) => {
    await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    assert.equal(agent.state().killSwitch, false)
    assert.equal(agent.health().ok, true)

    assert.equal(agent.setKillSwitch(true).enabled, true)
    assert.equal(agent.state().killSwitch, true)
    assert.equal(agent.health().ok, false)
    const blocked = await agent.handle({ event: 'screen_state', payload: { state: 'off' } })
    assert.ok(blocked.decisions.some((decision) => decision.reason === 'kill-switch'))

    agent.setKillSwitch(false)
    assert.equal(agent.health().ok, true)
    assert.equal(agent.health().events, 2)

    // 两次切换都进审计链，且链仍然完整。
    const audit = agent.listAudit({ limit: 20 })
    const killEntries = audit.filter((entry) => entry.action === 'kill-switch')
    assert.deepEqual(killEntries.map((entry) => entry.decision), ['disabled', 'enabled'])
    assert.equal(agent.verifyAudit().ok, true)
  })
})

test('规则启停与试算', async () => {
  await withFacade(async ({ agent }) => {
    const disabled = await agent.setRuleEnabled('r1', false)
    assert.equal(disabled.ok, true)
    assert.equal((await agent.handle({ event: 'screen_state', payload: { state: 'on' } })).decisions.length, 0)
    assert.equal((await agent.setRuleEnabled('missing', true)).error, 'rule-not-found')

    const preview = await agent.previewRule(
      { id: 'p1', trigger: { event: 'screen_state' }, action: { type: 'notify', title: 'x' } },
      { event: 'screen_state', payload: { state: 'on' } },
    )
    assert.equal(preview.ok, true)
    assert.equal(preview.matched, true)
    assert.equal((await agent.previewRule({ id: 'p2' }, { event: 'screen_state', payload: { state: 'on' } })).ok, false)
  })
})

test('规则导出与导入：非法规则整批拒绝', async () => {
  await withFacade(async ({ agent }) => {
    assert.equal((await agent.exportRules()).length, 1)
    const rejected = await agent.importRules([
      { id: 'ok', trigger: { event: 'screen_state' }, action: { type: 'notify', title: 't' } },
      { id: 'bad' },
    ])
    assert.equal(rejected.ok, false)
    assert.equal((await agent.exportRules()).length, 1)
    const accepted = await agent.importRules([{ id: 'ok', trigger: { event: 'screen_state' }, action: { type: 'notify', title: 't' } }])
    assert.equal(accepted.ok, true)
    assert.equal((await agent.exportRules()).length, 2)
    assert.equal(agent.listRuleRevisions('ok').length, 1)
  })
})

test('诊断包只含可诊断元数据，不含提示词与输出', async () => {
  await withFacade(async ({ agent }) => {
    await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    const diag = await agent.diagnostics()
    assert.equal(diag.version, 2)
    assert.equal(diag.killSwitch, false)
    assert.equal(diag.rules.length, 1)
    assert.equal(diag.rules[0].action, 'notify')
    assert.equal(diag.audit.ok, true)
    for (const run of diag.runs) {
      assert.equal(run.promptHash, undefined)
      assert.equal(run.outputSummary, undefined)
    }
    assert.doesNotThrow(() => JSON.stringify(diag))
  })
})

test('按 run 重试死信任务并写审计', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    const job = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'x' }, maxAttempts: 1 })
    assert.equal(eventStore.claimJob('test-worker').id, job.id)
    eventStore.failJob(job.id, { errorCode: 'llm-failed', errorMessage: 'boom', backoffMs: 0 })
    eventStore.startRun({ runId: 'run-retry', jobId: job.id })
    assert.equal(eventStore.getJob(job.id).status, 'dead')

    const retried = agent.retryRun('run-retry')
    assert.equal(retried.ok, true)
    assert.equal(eventStore.getJob(job.id).status, 'queued')
    assert.equal(eventStore.listAudit({ limit: 1 })[0].action, 'retry-run')

    assert.deepEqual(agent.retryRun('missing'), { ok: false, error: 'run-not-found' })

    // 已执行写操作的运行默认不重放，管理员确认后才强制重试。
    const job2 = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'y' }, maxAttempts: 1 })
    // 上一段重试让第一个任务重新排队，先认领它，才能拿到第二个任务。
    assert.equal(eventStore.claimJob('test-worker').id, job.id)
    assert.equal(eventStore.claimJob('test-worker').id, job2.id)
    eventStore.failJob(job2.id, { errorCode: 'llm-failed', errorMessage: 'boom', backoffMs: 0 })
    eventStore.startRun({ runId: 'run-write', jobId: job2.id })
    eventStore.appendRunStep('run-write', { kind: 'tool_call', detail: { tool: 'tap', step: 1 } })
    assert.deepEqual(agent.retryRun('run-write'), { ok: false, error: 'run-has-side-effects', steps: 1 })
    assert.equal(eventStore.getJob(job2.id).status, 'dead')
    assert.equal(agent.retryRun('run-write', { force: true }).ok, true)
    assert.equal(eventStore.getJob(job2.id).status, 'queued')
  })
})

test('管理面规则改动写审计', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    await agent.setRuleEnabled('r1', false)
    await agent.removeRule('r1')
    const actions = eventStore.listAudit({ limit: 5 }).map((entry) => entry.action)
    assert.deepEqual(actions, ['rule-remove', 'rule-toggle', 'rule-upsert'])
    assert.equal(eventStore.verifyAudit().ok, true)
  })
})

test('重启后只恢复没有副作用或审批痕迹的中断运行', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    const safeJob = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'safe' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-safe', jobId: safeJob.id })

    const writeJob = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'write' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-write', jobId: writeJob.id })
    eventStore.appendRunStep('run-write', { kind: 'tool_call', detail: { tool: 'tap' } })

    const approvalJob = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'approval' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-approval', jobId: approvalJob.id })
    eventStore.appendRunStep('run-approval', { kind: 'approval' })

    // 审批在重启时仍未决：恢复后记为 lost，动作从未执行，可以安全重放。
    const lostJob = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'lost' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-lost', jobId: lostJob.id })
    eventStore.appendRunStep('run-lost', { kind: 'approval' })
    eventStore.requestApproval({ runId: 'run-lost', stepId: 1, action: 'tap', argsDigest: 'd1', fingerprint: 'f1' })

    // 审批已被批准：无法证明动作没有执行过，不允许自动重放。
    const decidedJob = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'decided' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-decided', jobId: decidedJob.id })
    eventStore.appendRunStep('run-decided', { kind: 'approval' })
    const decidedId = eventStore.requestApproval({ runId: 'run-decided', stepId: 1, action: 'tap', argsDigest: 'd1', fingerprint: 'f1' })
    eventStore.settleApproval(decidedId, { status: 'settled' })

    assert.equal(eventStore.recoverInterrupted().runs, 5)

    const result = agent.resumeInterruptedJobs()
    assert.deepEqual(result.resumed.sort(), ['run-lost', 'run-safe'])
    assert.deepEqual(
      result.skipped.sort((a, b) => a.runId.localeCompare(b.runId)).map((item) => [item.runId, item.reason]),
      [
        ['run-approval', 'has-side-effects'],
        ['run-decided', 'has-side-effects'],
        ['run-write', 'has-side-effects'],
      ],
    )
    assert.equal(eventStore.getJob(safeJob.id).status, 'queued')
    assert.equal(eventStore.getJob(writeJob.id).status, 'failed')
    assert.equal(eventStore.getJob(approvalJob.id).status, 'failed')
    assert.equal(eventStore.getJob(lostJob.id).status, 'queued')
    assert.equal(eventStore.getJob(decidedJob.id).status, 'failed')

    const again = agent.resumeInterruptedJobs()
    assert.equal(again.resumed.length, 0)
    assert.ok(again.skipped.some((item) => item.runId === 'run-safe' && item.reason === 'already-resumed'))
  })
})

test('取消待审批：落库为 cancelled 并写审计，重复取消返回 not-found', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    const job = eventStore.enqueueJob({ jobType: 'agent-run', payload: { prompt: 'approval' }, maxAttempts: 3 })
    eventStore.claimJob('w')
    eventStore.startRun({ runId: 'run-cancel', jobId: job.id })
    const id = eventStore.requestApproval({ runId: 'run-cancel', stepId: 1, action: 'tap', argsDigest: 'd1', fingerprint: 'f1' })

    const result = agent.cancelApproval(id)
    assert.deepEqual(result, { ok: true, aborted: false })
    assert.equal(eventStore.getApproval(id).status, 'cancelled')
    assert.equal(eventStore.listAudit({ limit: 1 })[0].action, 'cancel-approval')

    assert.deepEqual(agent.cancelApproval(id), { ok: false, error: 'approval-not-found' })
    assert.deepEqual(agent.cancelApproval(9999), { ok: false, error: 'approval-not-found' })
  })
})

test('webhook 动作：注入的 DNS 解析器拒绝解析到内网的域名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-facade-webhook-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
    // 模拟 DNS 重绑定：域名解析到环回地址。
    resolveHost: async () => [{ address: '127.0.0.1' }],
  })
  try {
    const added = await agent.upsertRule({
      id: 'w1',
      trigger: { event: 'screen_state' },
      action: { type: 'webhook', url: 'https://rebind.example/hook', body: { note: 'x' } },
      cooldownMs: 0,
      mode: 'execute',
    })
    assert.equal(added.ok, true)
    const result = await agent.handle({ event: 'screen_state', payload: { state: 'on' } })
    assert.ok(
      result.decisions.some((decision) => decision.outcome === 'webhook-failed' && decision.error === 'blocked-webhook-address'),
    )
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('没有事件库时运维接口返回空值而不抛出', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-facade-'))
  const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), notify: async () => {} })
  try {
    assert.equal(agent.metrics(), null)
    assert.equal(agent.contextSnapshot(), null)
    assert.deepEqual(agent.listAudit(), [])
    assert.deepEqual(agent.verifyAudit(), { ok: true, entries: 0, brokenAt: null })
    assert.deepEqual(agent.listJobs(), [])
    assert.deepEqual(agent.listRuns(), [])
    assert.deepEqual(agent.listApprovals({}), [])
    const state = agent.state()
    assert.equal(state.eventStore, undefined)
    assert.equal(state.persistedDecisions, undefined)
    assert.equal(state.pendingApprovalCount, undefined)
    assert.equal(state.metrics, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('取消任务写审计', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    const job = eventStore.enqueueJob({ jobType: 'agent-run', payload: {} })
    const out = agent.cancelJob(job.id)
    assert.equal(out.ok, true)
    assert.equal(out.status, 'cancelled')
    const audit = agent.listAudit({ limit: 20 }).filter((entry) => entry.action === 'cancel-job')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].decision, 'allowed')
    assert.equal(agent.verifyAudit().ok, true)
  })
})

test('按运行取消：解析到任务后走同一条取消路径', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    const job = eventStore.enqueueJob({ jobType: 'agent-run', payload: {} })
    eventStore.startRun({ runId: 'run-cancel-2', jobId: job.id })
    const out = agent.cancelRun('run-cancel-2')
    assert.equal(out.ok, true)
    assert.equal(out.runId, 'run-cancel-2')
    assert.equal(out.jobId, job.id)
    assert.equal(eventStore.getJob(job.id).status, 'cancelled')
    assert.equal(agent.cancelRun('run-missing').error, 'run-not-found')
  })
})

test('config 只暴露非敏感字段', async () => {
  await withFacade(async ({ agent }) => {
    const config = agent.config()
    assert.equal(config.dailyTokenBudget, 200000)
    assert.equal(config.rateLimitPerMinute, 60)
    assert.equal(config.quietHours, null)
    assert.equal(config.webhookEnabled, false)
    assert.equal(typeof config.runTimeoutMs, 'number')
  })
})

test('同一来源短时间高频事件受规则速率上限约束（M3 验收）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-facade-rate-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
    rateLimitPerMinute: 3,
  })
  try {
    const added = await agent.upsertRule({
      id: 'r1',
      trigger: { event: 'webhook' },
      action: { type: 'notify', title: 't', body: 'b' },
      cooldownMs: 0,
      mode: 'execute',
    })
    assert.equal(added.ok, true)

    // 同一秒内来自同一来源的 20 条事件：令牌桶容量 3，前 3 次触发，其余 rate-limited。
    const outcomes = []
    for (let i = 0; i < 20; i++) {
      const result = await agent.ingestExternal({ sourceId: 'ci', eventId: `evt-${i}`, kind: 'build' })
      assert.equal(result.ok, true)
      for (const decision of result.decisions) outcomes.push(decision.outcome)
    }
    const notified = outcomes.filter((outcome) => outcome === 'notified').length
    const limited = outcomes.filter((outcome) => outcome === 'rate-limited').length
    assert.equal(notified, 3)
    assert.equal(limited, 17)

    // 被限流的决策照常留痕，事件本身都已落库（20 个不同 eventId 不触发幂等去重）。
    const decisions = eventStore.listDecisions({ limit: 100 }).filter((d) => d.ruleId === 'r1')
    assert.equal(decisions.filter((d) => d.outcome === 'rate-limited').length, 17)
    assert.equal(eventStore.stats().events, 20)

    // 决策可解释性：落库的决策 detail 里带条件逐项 explain（PRD M7-F2）。
    const withExplain = decisions.filter((d) => d.detail?.explain !== undefined)
    assert.equal(withExplain.length, decisions.length)
    const explain = withExplain[0].detail.explain
    assert.ok(Array.isArray(explain) && explain.length > 0, JSON.stringify(explain))
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
