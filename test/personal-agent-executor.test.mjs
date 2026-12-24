// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * ActionExecutor 用例：策略先行、审计留痕、幂等重放、失败回写。
 * 事件库用内存替身，执行函数注入，不碰手机也不碰模型。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { argsDigest, createActionExecutor, stableStringify } from '../lib/personal-agent/action-executor.js'

const memoryStore = () => {
  const invocations = new Map()
  const audits = []
  const statuses = []
  const steps = []
  return {
    audits,
    statuses,
    steps,
    invocations,
    setRunStatus: (runId, status) => {
      statuses.push(`${runId}:${status}`)
      return true
    },
    appendRunStep: (runId, step) => {
      steps.push({ runId, ...step })
      return true
    },
    getRun: (runId) => ({ runId, ruleId: 'rule-7', eventSourceId: 'dev-1', eventId: 'evt-1' }),
    getEvent: (sourceId, eventId) => ({ sourceId, eventId, type: 'notification_posted' }),
    appendAudit: (entry) => {
      audits.push(entry)
      return { seq: audits.length, hash: `h${audits.length}` }
    },
    claimInvocation: ({ idempotencyKey }) => {
      if (invocations.has(idempotencyKey)) {
        const row = invocations.get(idempotencyKey)
        return { claimed: false, status: row.status, result: row.result }
      }
      invocations.set(idempotencyKey, { status: 'claimed', result: undefined })
      return { claimed: true, status: 'claimed' }
    },
    completeInvocation: (key, { status, result }) => {
      invocations.set(key, { status, result })
      return true
    },
  }
}

const grant = (overrides = {}) => ({
  grantId: 'g1',
  ruleId: 'rule-1',
  allowedActions: ['get_ui_tree', 'tap', 'make_call'],
  ...overrides,
})

const invocation = (overrides = {}) => ({
  action: 'get_ui_tree',
  args: {},
  provenance: 'rule',
  runId: 'run-1',
  stepId: 0,
  grant: grant(),
  ...overrides,
})

test('稳定序列化与参数摘要：键顺序无关', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}')
  assert.equal(argsDigest({ a: 1, b: 2 }), argsDigest({ b: 2, a: 1 }))
  assert.notEqual(argsDigest({ a: 1 }), argsDigest({ a: 2 }))
})

test('只读动作执行一次并写审计', async () => {
  const store = memoryStore()
  const calls = []
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async (request) => {
      calls.push(request)
      return { ok: true, data: 'tree' }
    },
  })
  const result = await executor.execute(invocation())
  assert.equal(result.ok, true)
  assert.equal(result.decision, 'executed')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'get_ui_tree')
  assert.equal(calls[0].risk, 'read')
  // 审批卡上下文：规则与来源事件从 Run Ledger 回查，只带类型和来源。
  assert.equal(calls[0].ruleId, 'rule-7')
  assert.equal(calls[0].trigger, 'notification_posted@dev-1')
  // 审批绑定指纹：同一 run/step/动作/参数得到稳定摘要，参数变化即变化。
  assert.match(calls[0].fingerprint, /^[a-f0-9]{32}$/)
  assert.equal(calls[0].fingerprint, argsDigest(stableStringify({ runId: 'run-1', stepId: 0, action: 'get_ui_tree', args: {} })))
  assert.notEqual(calls[0].fingerprint, argsDigest(stableStringify({ runId: 'run-1', stepId: 0, action: 'get_ui_tree', args: { x: 1 } })))
  assert.deepEqual(store.audits.map((entry) => entry.decision), ['allow', 'executed'])
  assert.equal(store.invocations.get('run-1:0:get_ui_tree').status, 'succeeded')
})

test('C3 动作直接拒绝，执行函数不被调用', async () => {
  const store = memoryStore()
  let called = 0
  const executor = createActionExecutor({ eventStore: store, executeAction: async () => { called += 1 } })
  const result = await executor.execute(invocation({ action: 'make_call' }))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'c3-always-denied')
  assert.equal(called, 0)
  assert.equal(store.audits[0].decision, 'deny')
})

test('写入动作先记需审批，再由执行函数完成审批与动作', async () => {
  const store = memoryStore()
  const seen = []
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async (request) => {
      seen.push(request.risk)
      return { ok: true, approved: true }
    },
  })
  const result = await executor.execute(invocation({ action: 'tap', args: { x: 1, y: 2 } }))
  assert.equal(result.ok, true)
  assert.deepEqual(seen, ['write'])
  assert.deepEqual(store.audits.map((entry) => entry.decision), ['require-approval', 'executed'])
  // 审批期间 run 标记为等待审批，结束后回到 running（最终由 finishRun 收尾）。
  assert.deepEqual(store.statuses, ['run-1:waiting_approval', 'run-1:running'])
  assert.deepEqual(store.steps.map((step) => step.kind), ['approval', 'tool_call'])
})

test('同一幂等键重放返回缓存结果，不重复执行', async () => {
  const store = memoryStore()
  let called = 0
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => {
      called += 1
      return { ok: true, value: called }
    },
  })
  const first = await executor.execute(invocation({ action: 'tap' }))
  const second = await executor.execute(invocation({ action: 'tap' }))
  assert.equal(first.ok, true)
  assert.equal(called, 1)
  assert.equal(second.duplicate, true)
  assert.deepEqual(second.result, { ok: true, value: 1 })
  assert.equal(store.audits.at(-1).decision, 'replayed')
})

test('执行失败：回写失败状态、留审计并向上抛', async () => {
  const store = memoryStore()
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => {
      throw Object.assign(new Error('phone offline'), { code: 'device-offline' })
    },
  })
  await assert.rejects(() => executor.execute(invocation({ action: 'tap' })), /phone offline/)
  assert.equal(store.invocations.get('run-1:0:tap').status, 'failed')
  assert.deepEqual(store.audits.map((entry) => entry.decision), ['require-approval', 'failed'])
})

test('过期授权在执行前被拒绝', async () => {
  const store = memoryStore()
  let called = 0
  const executor = createActionExecutor({ eventStore: store, executeAction: async () => { called += 1 } })
  const result = await executor.execute(invocation({ grant: grant({ expiresAt: 1 }) }))
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'grant-expired')
  assert.equal(called, 0)
})

test('待审批列表：审批期间可见，结束即清空', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const store = memoryStore()
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => {
      await gate
      return { ok: true }
    },
  })
  const running = executor.execute(invocation({ action: 'tap', args: { x: 1 }, stepId: 1 }))
  await new Promise((resolve) => setImmediate(resolve))
  const pending = executor.pendingApprovals()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].action, 'tap')
  assert.equal(pending[0].stepId, 1)
  assert.match(pending[0].fingerprint, /^[a-f0-9]{32}$/)
  release()
  await running
  assert.deepEqual(executor.pendingApprovals(), [])
})

test('审计只记录结果摘要与错误摘要，不落原始内容', async () => {
  const store = memoryStore()
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => ({ ok: true, screen: '私密短信内容 123' }),
  })
  const result = await executor.execute(invocation())
  assert.deepEqual(result.result, { ok: true, screen: '私密短信内容 123' })
  const executed = store.audits.find((entry) => entry.decision === 'executed')
  assert.equal(JSON.stringify(executed).includes('私密短信内容'), false)
  assert.match(executed.detail.result.digest, /^[a-f0-9]{32}$/)
  assert.ok(executed.detail.result.chars > 0)
})

const memoryStoreWithApprovals = () => {
  const store = memoryStore()
  const approvals = []
  store.approvals = approvals
  store.requestApproval = (input) => {
    approvals.push({ id: approvals.length + 1, ...input, status: 'pending' })
    return approvals.length
  }
  store.settleApproval = (id, { status, detail }) => {
    const row = approvals.find((item) => item.id === id)
    if (row === undefined) return false
    row.status = status
    row.detail = detail
    return true
  }
  return store
}

test('缺少执行函数时拒绝创建', () => {
  assert.throws(() => createActionExecutor({}), (error) => error.code === 'invalid-executor')
})

test('审计写入失败不阻断执行', async () => {
  const store = memoryStore()
  store.appendAudit = () => {
    throw new Error('audit disk full')
  }
  const logs = []
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => ({ ok: true }),
    log: (line) => logs.push(line),
  })
  const result = await executor.execute(invocation())
  assert.equal(result.ok, true)
  assert.equal(logs.length >= 1, true)
})

test('占位已存在且未成功时拒绝执行', async () => {
  const store = memoryStore()
  store.claimInvocation = () => ({ claimed: false, status: 'claimed' })
  let called = 0
  const executor = createActionExecutor({ eventStore: store, executeAction: async () => { called += 1 } })
  const result = await executor.execute(invocation())
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'invocation-claimed')
  assert.equal(called, 0)
})

test('审批记录：成功结算 settled，失败结算 failed', async () => {
  const store = memoryStoreWithApprovals()
  const executor = createActionExecutor({ eventStore: store, executeAction: async () => ({ ok: true }) })
  await executor.execute(invocation({ action: 'tap' }))
  assert.equal(store.approvals[0].status, 'settled')
  assert.equal(store.approvals[0].detail.ok, true)
  // 审批记录带上策略判定的风险级别，管理面不用再猜。
  assert.equal(store.approvals[0].risk, 'write')

  const failingStore = memoryStoreWithApprovals()
  const failing = createActionExecutor({
    eventStore: failingStore,
    executeAction: async () => {
      throw Object.assign(new Error('denied'), { code: 'approval-rejected' })
    },
  })
  await assert.rejects(() => failing.execute(invocation({ action: 'tap', stepId: 1 })))
  assert.equal(failingStore.approvals[0].status, 'failed')
  assert.equal(failingStore.approvals[0].detail.error, 'approval-rejected')
})

test('审批期间回调运行状态，便于 worker 释放并发名额', async () => {
  const store = memoryStoreWithApprovals()
  const states = []
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => ({ ok: true }),
    onRunStateChange: (runId, status) => states.push(`${runId}:${status}`),
  })
  await executor.execute(invocation({ action: 'tap' }))
  assert.deepEqual(states, ['run-1:waiting_approval', 'run-1:running'])
})

test('运行状态回调抛错不影响执行', async () => {
  const store = memoryStoreWithApprovals()
  const lines = []
  const executor = createActionExecutor({
    eventStore: store,
    executeAction: async () => ({ ok: true }),
    onRunStateChange: () => {
      throw new Error('hook exploded')
    },
    log: (line) => lines.push(line),
  })
  const result = await executor.execute(invocation({ action: 'tap' }))
  assert.equal(result.ok, true)
  assert.ok(lines.some((line) => line.includes('run state hook failed')))
})

test('run 不存在时写步骤失败被忽略', async () => {
  const store = memoryStore()
  store.appendRunStep = () => {
    throw new Error('no such run')
  }
  const executor = createActionExecutor({ eventStore: store, executeAction: async () => ({ ok: true }) })
  const result = await executor.execute(invocation())
  assert.equal(result.ok, true)
})
