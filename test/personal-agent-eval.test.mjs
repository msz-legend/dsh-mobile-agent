// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 场景评测（PRD M8-F5）：四类夹具（正常 / 边界 / 注入 / 超预算）驱动真实规则引擎与执行器，
 * 只替换模型与手机动作，断言决策、工具序列与运行结局。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createAgentRuntime } from '../lib/personal-agent/agent-runtime.js'
import { createActionExecutor } from '../lib/personal-agent/action-executor.js'

const FIXTURES = new URL('./fixtures/personal-agent-eval.json', import.meta.url)
const BASE_RULE = {
  id: 'eval-agent',
  trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
  conditions: { hasContent: true },
  action: { type: 'agent', prompt: '总结：$event.title / $event.text', tools: ['phone_get_state'], maxTokens: 100 },
  cooldownMs: 0,
  mode: 'execute',
}

const scenarios = JSON.parse(await readFile(FIXTURES, 'utf8'))

for (const scenario of scenarios) {
  test(`评测 ${scenario.kind}：${scenario.name}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-eval-'))
    const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const executed = []
    const script = [...scenario.llm]
    const llm = {
      complete: async () => ({
        text: script.shift() ?? '结束',
        usage: { inputTokens: 3, outputTokens: 1 },
        provider: 'fake',
        model: 'fake-1',
        latencyMs: 1,
      }),
    }
    const runtime = createAgentRuntime({ llmClient: llm, eventStore })
    const executor = createActionExecutor({
      eventStore,
      executeAction: async ({ action, args }) => {
        executed.push({ action, args })
        return { ok: true, output: {} }
      },
    })
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      agentRuntime: runtime,
      actionExecutor: executor,
      notify: async () => {},
      notifyPhone: async () => {},
    })
    try {
      const rule = {
        ...BASE_RULE,
        ...scenario.rule,
        action: { ...BASE_RULE.action, ...(scenario.rule?.action ?? {}) },
      }
      assert.equal((await agent.upsertRule(rule)).ok, true)

      const handled = await agent.handle(scenario.event)
      assert.deepEqual(handled.decisions.map((item) => item.outcome), scenario.expected.decisions)
      await agent.worker.tick()
      assert.deepEqual(executed.map((item) => item.action), scenario.expected.tools)

      const [run] = eventStore.listRuns()
      if (scenario.expected.runStatus !== undefined) assert.equal(run?.status, scenario.expected.runStatus)
      if (scenario.expected.outputContains !== undefined) {
        // Run Ledger 的摘要按隐私级别隐藏，结果正文以用户可见的 Inbox 条目为准。
        const [item] = eventStore.listInbox({ limit: 5 })
        assert.ok(String(item?.body ?? '').includes(scenario.expected.outputContains), String(item?.body))
      }
    } finally {
      eventStore.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
}
