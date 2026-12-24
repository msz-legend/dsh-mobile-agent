// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 任务 worker 的用例：构造校验、生命周期（start/stop/dispose）、未知任务类型与处理器失败。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { createJobWorker } from '../lib/personal-agent/job-worker.js'

test('createJobWorker 需要带任务队列方法的 eventStore', () => {
  assert.throws(() => createJobWorker({}), /requires an eventStore/)
  assert.throws(() => createJobWorker({ eventStore: {} }), /requires an eventStore/)
})

test('start/stop/dispose 管理轮询定时器', async () => {
  let claimed = 0
  const eventStore = {
    claimJob: () => (claimed++ === 0 ? { id: 'j1', jobType: 'ok' } : null),
    completeJob: () => {},
    failJob: () => ({ status: 'failed' }),
  }
  const worker = createJobWorker({
    eventStore,
    handlers: { ok: async () => ({ done: true }) },
    pollIntervalMs: 10,
  })

  worker.start()
  worker.start()
  await new Promise((resolve) => setTimeout(resolve, 50))
  worker.stop()
  await worker.dispose()

  const afterStop = claimed
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(claimed, afterStop, 'stop 之后不再轮询')
  assert.ok(afterStop >= 1)
})

test('未知任务类型直接进死信并回调 onDead', async () => {
  let pending = [{ id: 'j1', jobType: 'mystery' }]
  const dead = []
  const eventStore = {
    claimJob: () => {
      const job = pending[0] ?? null
      pending = pending.slice(1)
      return job
    },
    failJob: (id, options) => ({ status: 'dead', id, errorCode: options.errorCode }),
  }
  const worker = createJobWorker({
    eventStore,
    handlers: {},
    onDead: async (info) => dead.push(info),
  })

  const processed = await worker.tick()
  assert.deepEqual(processed, [{ id: 'j1', jobType: 'mystery', status: 'dead' }])
  assert.equal(dead.length, 1)
  assert.equal(dead[0].errorCode, 'unknown-job-type')
})

test('处理器抛错时记录错误并回调 onDead', async () => {
  let pending = [{ id: 'j2', jobType: 'boom' }]
  const dead = []
  const lines = []
  const eventStore = {
    claimJob: () => {
      const job = pending[0] ?? null
      pending = pending.slice(1)
      return job
    },
    failJob: () => ({ status: 'dead' }),
  }
  const worker = createJobWorker({
    eventStore,
    handlers: {
      boom: async () => {
        throw Object.assign(new Error('kaput'), { code: 'kaput-code' })
      },
    },
    onDead: async (info) => dead.push(info),
    log: (line) => lines.push(line),
  })

  const processed = await worker.tick()
  assert.equal(processed[0].status, 'dead')
  assert.equal(processed[0].errorCode, 'kaput-code')
  assert.equal(dead[0].errorCode, 'kaput-code')
  assert.ok(lines.some((line) => line.includes('kaput')))
})

test('abortAll 中止正在执行的任务', async () => {
  let pending = [{ id: 'j3', jobType: 'slow' }]
  let started
  const startedPromise = new Promise((resolve) => { started = resolve })
  const failures = []
  const eventStore = {
    claimJob: () => { const job = pending[0] ?? null; pending = pending.slice(1); return job },
    completeJob: () => {},
    failJob: (id, options) => { failures.push({ id, ...options }); return { status: 'failed' } },
  }
  const worker = createJobWorker({
    eventStore,
    handlers: {
      slow: (job, { signal }) => new Promise((resolve, reject) => {
        started()
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })))
      }),
    },
  })

  const ticking = worker.tick()
  await startedPromise
  assert.equal(worker.abortAll(), 1)
  const processed = await ticking
  assert.equal(processed[0].status, 'failed')
  assert.equal(failures[0].errorCode, 'aborted')
})

test('abortJob 兼容字符串与数字 id', async () => {
  let pending = [{ id: 7, jobType: 'slow' }]
  let started
  const startedPromise = new Promise((resolve) => { started = resolve })
  const eventStore = {
    claimJob: () => { const job = pending[0] ?? null; pending = pending.slice(1); return job },
    completeJob: () => {},
    failJob: () => ({ status: 'failed' }),
  }
  const worker = createJobWorker({
    eventStore,
    handlers: {
      slow: (job, { signal }) => new Promise((resolve, reject) => {
        started()
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'aborted' })))
      }),
    },
  })
  const ticking = worker.tick()
  await startedPromise
  assert.equal(worker.abortJob('7'), true)
  await ticking
  assert.equal(worker.abortJob('7'), false)
})

test('concurrency 大于 1 时多个任务并行执行', async () => {
  let claimed = [{ id: 1, jobType: 'slow' }, { id: 2, jobType: 'slow' }]
  let started = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const store = {
    claimJob: () => (claimed.length > 0 ? claimed.shift() : null),
    completeJob: () => {},
    failJob: () => ({ status: 'failed' }),
  }
  const worker = createJobWorker({
    eventStore: store,
    concurrency: 2,
    handlers: {
      slow: async () => {
        started += 1
        if (started === 2) release()
        await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 500))])
        return 'ok'
      },
    },
  })
  const done = await worker.tick()
  assert.equal(started, 2)
  assert.deepEqual(done.map((item) => item.status), ['succeeded', 'succeeded'])
})

test('全局暂停时不再认领新任务，恢复后继续', async () => {
  let claimed = [{ id: 1, jobType: 'quick' }]
  let paused = true
  const store = {
    claimJob: () => (claimed.length > 0 ? claimed.shift() : null),
    completeJob: () => {},
    failJob: () => ({ status: 'failed' }),
  }
  const worker = createJobWorker({
    eventStore: store,
    isPaused: () => paused,
    handlers: { quick: async () => 'ok' },
  })

  assert.deepEqual(await worker.tick(), [])
  assert.equal(worker.tickDetached(), 0)
  assert.equal(claimed.length, 1, '暂停时任务仍留在队列里')

  paused = false
  const done = await worker.tick()
  assert.deepEqual(done.map((item) => item.status), ['succeeded'])
})

test('tickDetached：等待审批的任务不占并发名额', async () => {
  const pending = [{ id: 'j1', jobType: 'wait' }, { id: 'j2', jobType: 'quick' }]
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const started = []
  const eventStore = {
    claimJob: () => (pending.length > 0 ? pending.shift() : null),
    completeJob: () => {},
  }
  const worker = createJobWorker({
    eventStore,
    concurrency: 1,
    handlers: {
      wait: async () => {
        started.push('j1')
        await gate
        return 'ok'
      },
      quick: async () => {
        started.push('j2')
        return 'ok'
      },
    },
  })

  assert.equal(worker.tickDetached(), 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ['j1'])
  // 卡在审批上：手动标记等待后，第二个任务可以开始。
  assert.equal(worker.markWaiting('j1'), true)
  assert.equal(worker.tickDetached(), 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ['j1', 'j2'])
  assert.equal(worker.markWaiting('missing'), false)
  assert.equal(worker.markRunning('j1'), true)
  release()
  await new Promise((resolve) => setImmediate(resolve))
})

test('tick 正在进行时再次调用直接返回空', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let claimedOnce = false
  const eventStore = {
    claimJob: () => {
      if (claimedOnce) return null
      claimedOnce = true
      return { id: 'j1', jobType: 'slow' }
    },
    completeJob: () => {},
  }
  const worker = createJobWorker({ eventStore, handlers: { slow: async () => { await gate; return 'ok' } } })
  const first = worker.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(await worker.tick(), [])
  release()
  assert.equal((await first)[0].status, 'succeeded')
})

test('停机或预算耗尽按永久失败处理（terminal）', async () => {
  const failures = []
  const pending = [{ id: 'j1', jobType: 'guarded' }]
  const eventStore = {
    claimJob: () => (pending.length > 0 ? pending.shift() : null),
    failJob: (id, options) => {
      failures.push(options)
      return { status: 'dead' }
    },
  }
  const worker = createJobWorker({
    eventStore,
    handlers: {
      guarded: async () => {
        throw Object.assign(new Error('stopped'), { code: 'kill-switch' })
      },
    },
  })
  await worker.tick()
  assert.equal(failures[0].terminal, true)
})

test('轮询 tick 抛错只记录日志，不中断定时器', async () => {
  const lines = []
  let calls = 0
  const eventStore = {
    claimJob: () => {
      calls += 1
      if (calls === 1) throw new Error('db locked')
      return null
    },
  }
  const worker = createJobWorker({ eventStore, pollIntervalMs: 10, log: (line) => lines.push(line) })
  worker.start()
  await new Promise((resolve) => setTimeout(resolve, 40))
  worker.stop()
  await worker.dispose()
  assert.ok(lines.some((line) => line.includes('tick failed')))
})

test('dispose 等待进行中的 tick 收尾', async () => {
  const pending = [{ id: 'j1', jobType: 'slow' }]
  const eventStore = {
    claimJob: () => (pending.length > 0 ? pending.shift() : null),
    completeJob: () => {},
  }
  const worker = createJobWorker({
    eventStore,
    handlers: { slow: async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return 'ok' } },
  })
  const ticking = worker.tick()
  const started = Date.now()
  await worker.dispose()
  assert.ok(Date.now() - started >= 40)
  await ticking
})
