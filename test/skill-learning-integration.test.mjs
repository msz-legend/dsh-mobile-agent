// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 接线集成测试：控制面执行 → 轨迹暂存 → 轮次完成入队 → 后台 LLM 判定 → 落库。
 *
 * 只覆盖接线契约，不碰真机、真实 LLM 或线上数据库：
 *   - 控制面包装必须是旁路，任何异常都不改变原返回值；
 *   - 只读观察不触发沉淀，非正常完成/子会话不入队；
 *   - 没有可用模型时任务退避重试而不是崩掉；
 *   - 存储打不开时只降级学习子系统，手机能力照常。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createSkillLearningRuntime, withActivityTracking } from '../index.js'

const session = (id, origin) => ({ id, header: origin === undefined ? {} : { origin } })

const turnEnd = (turn, kind = 'completed') => ({ type: 'turn/end', data: { turn, reason: { kind } } })

const createFakeControlPlane = (results = {}) => {
  const calls = []
  return {
    calls,
    execute: async (deviceId, instruction) => {
      calls.push({ deviceId, instruction })
      const override = results[instruction.action]
      if (override !== undefined) return override
      return { instructionId: instruction.instructionId ?? 'i1', status: 'ok', data: { ok: true } }
    },
    notifyPhone: () => true,
  }
}

const createFakeLlm = (text) => {
  const calls = []
  return {
    calls,
    stream: (request) => {
      calls.push(request)
      return (async function* generate() {
        yield { type: 'text-delta', text }
      })()
    },
  }
}

const decision = (overrides = {}) =>
  JSON.stringify({
    decision: 'create_new',
    skillId: null,
    reason: '本轮完成了一个可复用的操作序列',
    confidence: 0.7,
    skill: {
      schemaVersion: 1,
      title: '打开设置并进入电池页',
      description: '从桌面进入系统设置的电池页面，用于查看耗电详情。',
      package: 'com.android.settings',
      scene: { summary: '桌面或设置首页', signals: ['设置图标可见'] },
      procedure: [
        { action: 'tap', target: '设置图标', purpose: '进入设置' },
        { action: 'tap', target: '电池', purpose: '打开电池页' },
      ],
      caveats: [],
    },
    ...overrides,
  })

const instruction = (overrides = {}) => ({
  instructionId: 'i1',
  sessionId: 's1',
  action: 'tap',
  payload: { x: 10, y: 20 },
  timeoutMs: 1000,
  issuedAt: Date.now(),
  ...overrides,
})

async function makeRuntime(overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skill-learning-integration-'))
  const llm = overrides.llm ?? createFakeLlm(decision())
  const ctx = {
    inject: (deps, cb) => {
      cb({ llm, agentDefaultModel: overrides.agentDefaultModel ?? { currentSelection: () => ({ provider: 'p', model: 'm' }) } })
    },
  }
  const runtime = createSkillLearningRuntime({
    ctx,
    log: () => {},
    dbPath: path.join(dir, 'skill-learning.sqlite'),
    autoStart: false,
    ...overrides,
    // ctx 与 llm 已由上面构造，避免被 overrides 覆盖成 undefined
    ...(overrides.ctx === undefined ? {} : {}),
  })
  return { runtime, llm, dir }
}

test('SLI1: a successful execution is learned when the turn completes', async () => {
  const { runtime, llm } = await makeRuntime()
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  await controlPlane.execute('d1', instruction())
  await runtime.handle(session('s1'), turnEnd(1))
  assert.equal(await runtime.ready(), true)

  const outcome = await runtime.worker.runOnce()
  assert.equal(outcome.status, 'succeeded')
  assert.equal(outcome.decision, 'create_new')
  assert.equal(llm.calls.length, 1)

  const stats = await runtime.store.stats()
  assert.equal(stats.byStatus.succeeded, 1)
  assert.equal(stats.skills, 1)
  await runtime.dispose()
})

test('SLI2: read-only observations alone never enqueue a job', async () => {
  const { runtime } = await makeRuntime()
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  await controlPlane.execute('d1', instruction({ action: 'observe', payload: { format: 'png' } }))
  await controlPlane.execute('d1', instruction({ action: 'get_ui_tree', payload: {} }))
  await runtime.handle(session('s1'), turnEnd(1))
  assert.equal(await runtime.ready(), true)

  const stats = await runtime.store.stats()
  assert.equal(stats.total, 0)
  await runtime.dispose()
})

test('SLI3: an aborted or failed turn never enqueues a job', async () => {
  const { runtime } = await makeRuntime()
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  await controlPlane.execute('d1', instruction())
  await runtime.handle(session('s1'), turnEnd(1, 'error'))
  assert.equal(await runtime.ready(), true)
  assert.equal((await runtime.store.stats()).total, 0)

  await controlPlane.execute('d1', instruction({ instructionId: 'i2' }))
  await runtime.handle(session('s1'), turnEnd(2))
  assert.equal((await runtime.store.stats()).total, 1)
  await runtime.dispose()
})

test('SLI4: subagent sessions and failed executions never enqueue', async () => {
  const { runtime } = await makeRuntime()
  const controlPlane = withActivityTracking(
    createFakeControlPlane({ tap: { status: 'error', error: { code: 'device_offline' } } }),
    runtime.tracker,
  )

  await controlPlane.execute('d1', instruction())
  await runtime.handle(session('s1', 'subagent'), turnEnd(1))
  await runtime.handle(session('s1'), turnEnd(2))
  assert.equal(await runtime.ready(), true)
  assert.equal((await runtime.store.stats()).total, 0)
  await runtime.dispose()
})

test('SLI5: the wrapper is a pure bypass — results and errors pass through untouched', async () => {
  const { runtime } = await makeRuntime()
  const expected = { status: 'ok', data: { value: 42 } }
  const controlPlane = withActivityTracking(createFakeControlPlane({ tap: expected }), runtime.tracker)
  assert.deepEqual(await controlPlane.execute('d1', instruction()), expected)

  // 记录器抛错也不能影响返回值。
  const throwingTracker = {
    record: () => {
      throw new Error('tracker exploded')
    },
  }
  const wrapped = withActivityTracking(createFakeControlPlane({ tap: expected }), throwingTracker)
  assert.deepEqual(await wrapped.execute('d1', instruction()), expected)

  // 不是 Promise 的同步返回值同样原样透传。
  const sync = withActivityTracking({ execute: () => expected }, runtime.tracker)
  assert.deepEqual(sync.execute('d1', instruction()), expected)
  await runtime.dispose()
})

test('SLI6: without an available model the job retries instead of crashing', async () => {
  const { runtime } = await makeRuntime({
    agentDefaultModel: { currentSelection: () => null },
  })
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  await controlPlane.execute('d1', instruction())
  await runtime.handle(session('s1'), turnEnd(1))
  assert.equal(await runtime.ready(), true)

  const outcome = await runtime.worker.runOnce()
  assert.equal(outcome.status, 'retry')
  assert.equal(outcome.code, 'no-model-selection')
  assert.equal((await runtime.store.stats()).skills, 0)
  await runtime.dispose()
})

test('SLI7: dispose stops the pipeline and later events are ignored', async () => {
  const { runtime } = await makeRuntime()
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  await runtime.ready()
  await runtime.dispose()
  await controlPlane.execute('d1', instruction())
  await runtime.handle(session('s1'), turnEnd(1))
  assert.equal(runtime.tracker.pendingSessions(), 0)
})

test('SLI8: an unusable database only disables learning, never the phone path', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skill-learning-broken-'))
  // 用目录当库文件路径，DatabaseSync 必然打不开。
  const badPath = path.join(dir, 'not-a-db')
  await mkdir(badPath)
  const logs = []
  const runtime = createSkillLearningRuntime({
    ctx: { inject: (deps, cb) => cb({ llm: createFakeLlm(decision()), agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } }) },
    log: (message) => logs.push(message),
    dbPath: badPath,
    autoStart: false,
  })
  const controlPlane = withActivityTracking(createFakeControlPlane(), runtime.tracker)

  const result = await controlPlane.execute('d1', instruction())
  assert.equal(result.status, 'ok')
  await runtime.handle(session('s1'), turnEnd(1))
  assert.equal(await runtime.ready(), false)
  assert.equal(runtime.isDisabled(), true)
  assert.ok(logs.some((line) => line.includes('skill learning')), '降级必须留下明确日志')
  await runtime.dispose()
})
