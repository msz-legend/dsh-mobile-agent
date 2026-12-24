// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 端到端验收：外部事件（webhook）→ 持久化 → 规则 → 模型 → 工具执行 → 审计 → 结果回投。
 * 使用真实 SQLite、真实规则引擎与执行器，只替换模型与手机动作。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createAgentRuntime } from '../lib/personal-agent/agent-runtime.js'
import { createActionExecutor } from '../lib/personal-agent/action-executor.js'

const SECRET = 'e2e-secret'
const sign = (raw, timestamp) => `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${raw}`).digest('hex')}`

test('端到端：webhook 事件触发模型任务并执行受控工具', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-e2e-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const executed = []
  const script = ['{"tool":"phone_get_state","args":{}}', '手机状态已读取']
  const llm = {
    complete: async () => ({
      text: script.shift() ?? '{"answer":"无"}',
      usage: { inputTokens: 5, outputTokens: 2 },
      provider: 'fake',
      model: 'fake-1',
      latencyMs: 1,
    }),
  }
  const runtime = createAgentRuntime({ llmClient: llm, eventStore })
  const executor = createActionExecutor({
    eventStore,
    executeAction: async ({ action, args, grant }) => {
      executed.push({ action, args, grant })
      return { ok: true, output: { battery: 80 } }
    },
  })
  const notified = []
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    agentRuntime: runtime,
    actionExecutor: executor,
    webhookSecret: SECRET,
    notify: async (payload) => notified.push(payload),
    notifyPhone: async () => {},
  })
  try {
    const added = await agent.upsertRule({
      id: 'e2e-webhook-agent',
      trigger: { event: 'webhook' },
      conditions: {},
      action: { type: 'agent', prompt: '看下手机状态', tools: ['phone_get_state'] },
      cooldownMs: 0,
      mode: 'execute',
    })
    assert.equal(added.ok, true)

    const body = JSON.stringify({ eventId: 'evt-e2e-0001', event: 'build.finished', payload: { ok: true }, traceId: 'trace-e2e-1' })
    const timestamp = String(Date.now())
    const received = await agent.receiveWebhook(body, {
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': sign(body, timestamp),
    })
    assert.equal(received.ok, true)
    assert.equal(received.decisions.length, 1)
    assert.equal(received.decisions[0].outcome, 'agent-queued')

    await agent.worker.tick()
    assert.equal(executed.length, 1, JSON.stringify(eventStore.listRuns()[0]))
    assert.equal(executed[0].action, 'phone_get_state')
    assert.deepEqual(executed[0].args, {})
    // 自动化授权带上触发来源、主体与有效期，过期后 fail-closed。
    assert.equal(executed[0].grant.triggerSource, 'webhook')
    assert.equal(executed[0].grant.user, 'local-user')
    assert.ok(executed[0].grant.expiresAt > Date.now())
    // 规则命中时先有入队通知，模型任务结束后再有一份结果通知。
    const outcomes = notified.map((item) => item.outcome)
    assert.deepEqual(outcomes, ['agent-queued', 'agent-result'])
    assert.equal(notified[1].text, '手机状态已读取')

    const [run] = eventStore.listRuns()
    assert.equal(run.status, 'succeeded')
    assert.equal(run.traceId, 'trace-e2e-1', '事件 traceId 贯穿到 Run Ledger')
    assert.equal(run.inputTokens, 10)
    assert.equal(run.outputTokens, 4)
    assert.equal(eventStore.getRun(run.runId).status, 'succeeded')
    assert.ok(eventStore.listRunSteps(run.runId).some((step) => step.kind === 'tool_call'), '工具调用步骤可查询')
    assert.equal(eventStore.getRun('run-missing'), null)
    assert.equal(eventStore.verifyAudit().ok, true)
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
