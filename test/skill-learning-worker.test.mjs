// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 后台沉淀 worker 测试：假 LLM 覆盖三决策、非法输出、超时、目录过期与重试耗尽。
 * 全部使用临时真实 SQLite，不碰真机、不连外部网关。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createSkillLearningStore } from '../lib/skill-learning-store.js'
import { createSkillLearningWorker } from '../lib/skill-learning-worker.js'

const trace = () => ({
  schemaVersion: 1,
  entries: [{ tool: 'phone_tap', action: 'tap', status: 'ok', payload: { x: 1, y: 2 } }],
})

const skill = (title = '新建笔记') => ({
  schemaVersion: 1,
  title,
  description: '在笔记列表页新建一条笔记并写入正文。',
  package: 'com.example.notes',
  scene: { summary: '笔记列表页', signals: ['fab_add'] },
  procedure: [{ action: 'tap', target: 'resourceId=fab_add', purpose: '新建' }],
  caveats: [],
})

async function openStore(overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skill-learning-worker-'))
  const store = createSkillLearningStore({ dbPath: path.join(dir, 'skill-learning.sqlite'), log: () => {}, ...overrides })
  await store.open()
  return store
}

/** 返回固定文本的假 LLM，并记录收到的 prompt。 */
const fakeLlm = (text) => {
  const calls = []
  return {
    calls,
    llm: {
      stream: (request) => {
        calls.push(request)
        return (async function* generate() {
          yield { type: 'text-delta', text }
        })()
      },
    },
  }
}

const selection = { provider: 'fake', model: 'fake-model' }

const workerFor = (store, llm, overrides = {}) =>
  createSkillLearningWorker({
    store,
    llm,
    agentDefaultModel: { currentSelection: () => selection },
    log: () => {},
    llmTimeoutMs: 2_000,
    ...overrides,
  })

const enqueue = (store, turn = '1', sessionId = 's1') => store.enqueue({ sessionId, turn, trace: trace() })

test('SLW1: skip_duplicate succeeds without writing any skill', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const { llm, calls } = fakeLlm(JSON.stringify({ decision: 'skip_duplicate', reason: 'already covered', skill: null }))
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'succeeded')
  assert.equal(result.decision, 'skip_duplicate')
  const job = await store.getJob(id)
  assert.equal(job.status, 'succeeded')
  assert.equal(job.trace, null)
  assert.equal((await store.stats()).skills, 0)
  assert.equal(calls.length, 1)
  await store.close()
})

test('SLW2: create_new writes version 1 candidate and activates it', async () => {
  const store = await openStore()
  await enqueue(store)
  const { llm } = fakeLlm(JSON.stringify({ decision: 'create_new', reason: 'new scene', skill: skill(), confidence: 0.8 }))
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'succeeded')
  assert.equal(result.decision, 'create_new')
  const catalog = await store.readCatalog()
  assert.equal(catalog.skills.length, 1)
  assert.equal(catalog.skills[0].activeVersion, 1)
  assert.equal(catalog.skills[0].versions[0].status, 'candidate')
  assert.equal(catalog.skills[0].versions[0].content.title, '新建笔记')
  await store.close()
})

test('SLW3: update_existing appends a revision to the referenced skill', async () => {
  const store = await openStore()
  const seeded = await store.createSkillDirect({ skill: skill('旧标题'), status: 'candidate' })
  await enqueue(store)
  const { llm } = fakeLlm(
    JSON.stringify({ decision: 'update_existing', skillId: seeded.skillId, reason: 'add branch', skill: skill('新标题') }),
  )
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'succeeded')
  const catalog = await store.readCatalog()
  assert.equal(catalog.skills.length, 1)
  assert.equal(catalog.skills[0].versions.length, 2)
  assert.equal(catalog.skills[0].activeVersion, 2)
  assert.equal(catalog.skills[0].versions[1].content.title, '新标题')
  await store.close()
})

test('SLW4: invalid model output retries and finally dead-letters', async () => {
  // 退避设为 0：重试立刻到期，避免测试里等真实退避。
  const store = await openStore({ backoffBaseMs: 0, backoffMaxMs: 0 })
  const { id } = await enqueue(store)
  const { llm } = fakeLlm('这不是 JSON')
  const worker = workerFor(store, llm)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await worker.runOnce()
  }
  const job = await store.getJob(id)
  assert.equal(job.status, 'dead_letter')
  assert.equal(job.trace, null)
  assert.equal(job.errorCode, 'invalid-json')
  await store.close()
})

test('SLW5: a throwing LLM is recorded as a retryable failure', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const llm = {
    stream: () => {
      throw Object.assign(new Error('upstream 502'), { code: 'upstream-error' })
    },
  }
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  const job = await store.getJob(id)
  assert.equal(job.status, 'retry')
  assert.equal(job.errorCode, 'upstream-error')
  assert.ok(job.nextAttemptAt > job.updatedAt)
  await store.close()
})

test('SLW6: no model selection fails the job without calling the model', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const { llm, calls } = fakeLlm('{}')
  const worker = workerFor(store, llm, { agentDefaultModel: null })
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  assert.equal(calls.length, 0)
  const job = await store.getJob(id)
  assert.equal(job.errorCode, 'no-model-selection')
  await store.close()
})

test('SLW7: a catalog changed during the model call is rejected, not written', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  // 模型调用期间插入另一条 Skill，使 worker 手里的 catalogHash 过期。
  const { llm } = fakeLlm(JSON.stringify({ decision: 'create_new', reason: 'x', skill: skill() }))
  const racing = {
    stream: (request) => {
      store.createSkillDirect({ skill: skill('并发写入'), status: 'candidate' })
      return llm.stream(request)
    },
  }
  const worker = workerFor(store, racing)
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  const job = await store.getJob(id)
  assert.equal(job.errorCode, 'catalog-stale')
  assert.equal((await store.readCatalog()).skills.length, 1)
  await store.close()
})

test('SLW8: the prompt carries the new scenario, every existing skill and the catalog hash', async () => {
  const store = await openStore()
  await store.createSkillDirect({ skill: skill('已有技能'), status: 'candidate' })
  await enqueue(store)
  const { llm, calls } = fakeLlm(JSON.stringify({ decision: 'skip_duplicate', reason: 'ok' }))
  const worker = workerFor(store, llm)
  await worker.runOnce()
  const messages = calls[0].messages
  assert.equal(messages.length, 1)
  assert.equal(messages[0].role, 'user')
  // content 是 DSH content-block 数组（llm.stream 的契约），不是裸字符串。
  assert.ok(Array.isArray(messages[0].content))
  assert.equal(messages[0].content[0].type, 'text')
  const text = messages[0].content[0].text
  assert.match(text, /newScenario/)
  assert.match(text, /existingSkills/)
  assert.match(text, /catalogHash/)
  assert.match(text, /skip_duplicate/)
  assert.match(text, /update_existing/)
  assert.match(text, /create_new/)
  assert.match(text, /已有技能/)
  assert.match(text, /phone_tap/)
  assert.equal(calls[0].provider, 'fake')
  assert.equal(calls[0].model, 'fake-model')
  await store.close()
})

test('SLW9: runOnce reports idle when the queue is empty', async () => {
  const store = await openStore()
  const { llm } = fakeLlm('{}')
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'idle')
  await store.close()
})

test('SLW10: a hung model call times out and retries', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const llm = {
    stream: ({ signal }) =>
      (async function* generate() {
        // 永不产出，只在 abort 时结束
        await new Promise((resolve) => {
          if (signal?.aborted) resolve()
          else signal?.addEventListener('abort', resolve, { once: true })
        })
      })(),
  }
  const worker = workerFor(store, llm, { llmTimeoutMs: 30 })
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  const job = await store.getJob(id)
  assert.equal(job.errorCode, 'llm-timeout')
  await store.close()
})

test('SLW11: notify() drains a job that was enqueued after start', async () => {
  const store = await openStore()
  const { llm } = fakeLlm(JSON.stringify({ decision: 'skip_duplicate', reason: 'ok' }))
  const worker = workerFor(store, llm, { pollIntervalMs: 5 })
  worker.start()
  try {
    await enqueue(store, '9', 's9')
    worker.notify()
    const deadline = Date.now() + 2_000
    let stats = await store.stats()
    while (stats.byStatus?.succeeded !== 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      stats = await store.stats()
    }
    assert.equal(stats.byStatus?.succeeded, 1)
  } finally {
    worker.dispose()
    await store.close()
  }
})

test('SLW12: dispose stops the loop and aborts the in-flight call', async () => {
  const store = await openStore()
  let observedSignal = null
  // 永不产出的模型调用：确保 dispose 时确实有在途请求可中断。
  const capturing = {
    stream: (request) => {
      observedSignal = request.signal
      return (async function* generate() {
        await new Promise((resolve) => {
          if (request.signal?.aborted) resolve()
          else request.signal?.addEventListener('abort', resolve, { once: true })
        })
      })()
    },
  }
  const worker = workerFor(store, capturing, { pollIntervalMs: 5, llmTimeoutMs: 60_000 })
  worker.start()
  await enqueue(store)
  worker.notify()
  // 等到模型调用真正开始（signal 已记录）再关停。
  const deadline = Date.now() + 2_000
  while (observedSignal === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.notEqual(observedSignal, null)
  worker.dispose()
  assert.equal(worker.isRunning(), false)
  assert.equal(observedSignal.aborted, true)
  await store.close()
})

test('SLW13: a finish chunk with an upstream failure keeps its real error code', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const llm = {
    stream: () => (async function* generate() {
      yield { type: 'reasoning-delta', text: 'thinking' }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: 'model produced no content' } },
      }
    })(),
  }
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  const job = await store.getJob(id)
  assert.equal(job.errorCode, 'EMPTY_RESPONSE')
  assert.match(job.errorMessage, /model produced no content/)
  await store.close()
})

test('SLW14: reasoning-only output is reported distinctly from an empty stream', async () => {
  const store = await openStore()
  const { id } = await enqueue(store)
  const llm = {
    stream: () => (async function* generate() {
      yield { type: 'reasoning-delta', text: '这是一段只有思考没有正文的输出' }
    })(),
  }
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'retry')
  const job = await store.getJob(id)
  assert.equal(job.errorCode, 'empty-output')
  assert.match(job.errorMessage, /reasoning-only output/)
  await store.close()
})

test('SLW15: visible text wins when the stream also carries reasoning', async () => {
  const store = await openStore()
  await enqueue(store)
  const llm = {
    stream: () => (async function* generate() {
      yield { type: 'reasoning-delta', text: 'internal reasoning' }
      yield { type: 'text-delta', text: JSON.stringify({ decision: 'skip_duplicate', reason: 'covered' }) }
    })(),
  }
  const worker = workerFor(store, llm)
  const result = await worker.runOnce()
  assert.equal(result.status, 'succeeded')
  assert.equal(result.decision, 'skip_duplicate')
  await store.close()
})
