// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDshVisionBridge } from '../lib/dsh-vision-bridge.js'

// 构造注入了 mock DSH 服务的 ctx（模拟 cordis ctx.inject 回调）
const ctxWith = (services) => ({
  inject: (deps, cb) => cb(services),
})

const baseArgs = {
  prompt: 'locate button',
  imageBase64: 'QUJD',
  mimeType: 'image/jpeg',
  selection: { provider: 'magpie', model: 'group/never-stuck' },
}

test('VB1 no llm service → llm-unavailable', async () => {
  const { callModel } = createDshVisionBridge(ctxWith({}))
  await assert.rejects(() => callModel(baseArgs), (e) => e.code === 'llm-unavailable')
})

test('VB2 no attachments service → attachments-unavailable', async () => {
  const { callModel } = createDshVisionBridge(ctxWith({ llm: { stream: async function* () {} } }))
  await assert.rejects(() => callModel(baseArgs), (e) => e.code === 'attachments-unavailable')
})

test('VB3 model without image modality → model-not-vision (explicit, no fallback)', async () => {
  const llm = {
    resolveModelInfo: async () => ({ inputModalities: ['text'] }),
    stream: async function* () { throw new Error('should not be called') },
  }
  const attachments = { admitPromptContent: async (c) => c }
  const { callModel } = createDshVisionBridge(ctxWith({ llm, attachments }))
  await assert.rejects(
    () => callModel(baseArgs),
    (e) => e.code === 'model-not-vision' && /不支持图像输入/.test(e.message),
  )
})

test('VB4 selection fallback to agentDefaultModel when exec has none', async () => {
  const seen = {}
  const llm = {
    resolveModelInfo: async () => ({ inputModalities: ['image'] }),
    stream: async function* (opts) {
      seen.opts = opts
      yield { type: 'text-delta', text: '{"bbox":' }
      yield { type: 'text-delta', text: '[1,2,3,4]}' }
    },
  }
  const attachments = {
    admitPromptContent: async (c) => { seen.content = c; return c.map((p) => p.type === 'image' ? { type: 'image', attachment: { ref: 'x' } } : p) },
  }
  const agentDefaultModel = { currentSelection: () => ({ provider: 'magpie', model: 'vision-model', reasoningEffort: 'high' }) }
  const { callModel } = createDshVisionBridge(ctxWith({ llm, attachments, agentDefaultModel }))
  const out = await callModel({ ...baseArgs, selection: null })
  assert.equal(out.text, '{"bbox":[1,2,3,4]}')
  assert.equal(seen.opts.provider, 'magpie')
  assert.equal(seen.opts.model, 'vision-model')
  assert.equal(seen.opts.reasoningEffort, 'high')
  assert.deepEqual(seen.opts.messages[0].content[1], { type: 'image', attachment: { ref: 'x' } })
  assert.equal(seen.content[1].mediaType, 'image/jpeg')
})

test('VB5 committed selection wins over default; png mime → image/png', async () => {
  const seen = {}
  const llm = {
    resolveModelInfo: async () => ({ inputModalities: ['image'] }),
    stream: async function* () { yield { type: 'text-delta', text: 'ok' } },
  }
  const attachments = { admitPromptContent: async (c) => { seen.content = c; return c } }
  const agentDefaultModel = { currentSelection: () => ({ provider: 'default', model: 'default-model' }) }
  const { callModel } = createDshVisionBridge(ctxWith({ llm, attachments, agentDefaultModel }))
  const out = await callModel({
    ...baseArgs,
    mimeType: 'image/png',
    selection: { provider: 'session', model: 'session-model' },
  })
  assert.equal(out.text, 'ok')
  assert.equal(seen.content[1].mediaType, 'image/png')
})

test('VB6 no model selection anywhere → no-model-selection', async () => {
  const llm = { resolveModelInfo: async () => ({ inputModalities: ['image'] }), stream: async function* () {} }
  const attachments = { admitPromptContent: async (c) => c }
  const { callModel } = createDshVisionBridge(ctxWith({ llm, attachments, agentDefaultModel: {} }))
  await assert.rejects(() => callModel({ ...baseArgs, selection: null }), (e) => e.code === 'no-model-selection')
})

test('VB7 empty model text → vlm-empty', async () => {
  const llm = {
    resolveModelInfo: async () => ({ inputModalities: ['image'] }),
    stream: async function* () {},
  }
  const attachments = { admitPromptContent: async (c) => c }
  const { callModel } = createDshVisionBridge(ctxWith({ llm, attachments }))
  await assert.rejects(() => callModel(baseArgs), (e) => e.code === 'vlm-empty')
})
