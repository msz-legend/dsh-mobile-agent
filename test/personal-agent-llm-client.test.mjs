// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

import { createLlmClient, extractJson } from '../lib/personal-agent/llm-client.js'

const selection = { provider: 'test', model: 'fake-model', reasoningEffort: 'low' }

const fakeModel = (chunks) => ({
  stream: () => (async function* () {
    for (const chunk of chunks) {
      if (typeof chunk === 'function') {
        await chunk()
        continue
      }
      yield chunk
    }
  })(),
})

const modelService = (model) => ({
  llm: model,
  agentDefaultModel: { currentSelection: () => selection },
})

test('complete aggregates text deltas and usage', async () => {
  const client = createLlmClient({
    ...modelService(fakeModel([{ type: 'text-delta', text: '你好' }, { type: 'text-delta', text: '，世界' }, { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 12, outputTokens: 5 } }])),
  })
  const result = await client.complete({ prompt: 'hi' })
  assert.equal(result.text, '你好，世界')
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 5 })
  assert.equal(result.model, 'fake-model')
})

test('finish with error reason throws the upstream code instead of empty-output', async () => {
  const client = createLlmClient({
    ...modelService(fakeModel([{ type: 'finish', reason: { kind: 'error', failure: { code: 'rate-limited', message: 'slow down' } } }])),
  })
  await assert.rejects(client.complete({ prompt: 'hi' }), (error) => {
    assert.equal(error.code, 'rate-limited')
    return true
  })
})

test('empty output and missing model selection are distinct errors', async () => {
  const empty = createLlmClient({ ...modelService(fakeModel([{ type: 'reasoning-delta', text: 'thinking' }, { type: 'finish', reason: { kind: 'stop' } }])) })
  await assert.rejects(empty.complete({ prompt: 'hi' }), (error) => error.code === 'empty-output')

  const noSelection = createLlmClient({ llm: fakeModel([{ type: 'text-delta', text: 'x' }]), agentDefaultModel: null })
  await assert.rejects(noSelection.complete({ prompt: 'hi' }), (error) => error.code === 'no-model-selection')

  const noLlm = createLlmClient({})
  await assert.rejects(noLlm.complete({ prompt: 'hi' }), (error) => error.code === 'llm-unavailable')
})

test('complete honors timeout', async () => {
  const slow = {
    stream: () => (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 50))
      yield { type: 'text-delta', text: 'late' }
    })(),
  }
  const client = createLlmClient({ ...modelService(slow), timeoutMs: 5 })
  await assert.rejects(client.complete({ prompt: 'hi' }), (error) => error.code === 'llm-timeout')
})

test('extractJson tolerates fences and surrounding prose', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(extractJson('结果如下：{"a":{"b":2}} 以上。'), { a: { b: 2 } })
  assert.equal(extractJson('not json'), null)
})

test('completeJson retries once on validation failure', async () => {
  const replies = ['{"summary":""}', '{"summary":"好的"}']
  let index = 0
  const model = {
    stream: () => (async function* () {
      yield { type: 'text-delta', text: replies[index++] }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
  const client = createLlmClient(modelService(model))
  const result = await client.completeJson({
    prompt: 'summarize',
    validate: (value) => (typeof value.summary === 'string' && value.summary.length > 0 ? null : 'summary-required'),
  })
  assert.deepEqual(result.json, { summary: '好的' })
  assert.equal(index, 2)
})
