// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 运行时长上限：超时信号传给模型与工具，Run Ledger 以 run-timeout 收尾。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createAgentRuntime } from '../lib/personal-agent/agent-runtime.js'

const hangingLlm = {
  complete: ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'llm-aborted' })))
  }),
}

test('运行超时后以 run-timeout 收尾并写入 Run Ledger', async () => {
  const finished = []
  const eventStore = {
    startRun: () => {},
    appendRunStep: () => {},
    finishRun: (runId, detail) => finished.push({ runId, ...detail }),
  }
  const runtime = createAgentRuntime({ llmClient: hangingLlm, eventStore })

  await assert.rejects(
    runtime.run({ runId: 'r1', prompt: 'hang', timeoutMs: 20 }),
    (error) => error.code === 'run-timeout',
  )
  assert.equal(finished[0].status, 'failed')
  assert.equal(finished[0].errorCode, 'run-timeout')
})

test('未设置时长上限时不超时', async () => {
  const llm = {
    complete: async () => ({ text: 'ok', usage: { inputTokens: 1, outputTokens: 1 }, provider: 'fake', model: 'fake', latencyMs: 1 }),
  }
  const runtime = createAgentRuntime({ llmClient: llm })
  const result = await runtime.run({ runId: 'r2', prompt: 'quick' })
  assert.equal(result.status, 'succeeded')
})
