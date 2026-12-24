// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  validateWorkflow,
  createWorkflowEngine,
  evaluateCondition,
} from '../lib/personal-agent/workflow.js'
import { createRuleEngine } from '../lib/personal-agent/rule-engine.js'

const rulesOf = (list) => ({
  listEnabled: () => list.filter((rule) => rule.enabled !== false),
  list: () => list,
  get: (id) => list.find((rule) => rule.id === id),
})

const actionStep = (id, action, args = {}) => ({ id, type: 'action', action, args })

test('validateWorkflow：合法定义通过，非法形态给出具体错误', () => {
  assert.deepEqual(validateWorkflow({ id: 'wf-1', steps: [actionStep('s1', 'notify')] }), { ok: true, errors: [] })
  // 分支/循环/子任务组合
  const composite = {
    id: 'wf-2',
    steps: [
      {
        id: 'b1',
        type: 'branch',
        cases: [{ when: { left: '@event.kind', op: 'eq', right: 'alert' }, steps: [actionStep('s2', 'notify')] }],
        else: [actionStep('s3', 'notify')],
      },
      { id: 'l1', type: 'loop', times: 3, body: [actionStep('s4', 'wait_ui')] },
      { id: 'sub1', type: 'subtask', workflow: { id: 'wf-sub', steps: [actionStep('s5', 'notify')] } },
    ],
  }
  assert.deepEqual(validateWorkflow(composite), { ok: true, errors: [] })
  // 各种非法形态
  const bad = validateWorkflow({ id: 'wf-bad', steps: [{ id: 'x', type: 'mystery' }] })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((line) => line.includes('unknown step type')))
  assert.equal(validateWorkflow({ id: 'wf-bad' }).ok, false)
  assert.equal(validateWorkflow({ id: 'wf-bad', steps: [] }).ok, false)
  assert.equal(validateWorkflow({ id: 'bad id!', steps: [actionStep('s', 'notify')] }).ok, false)
  assert.equal(validateWorkflow({ id: 'wf', steps: [actionStep('s', '')] }).ok, false)
  assert.equal(validateWorkflow({ id: 'wf', steps: [{ id: 's', type: 'loop', body: [] }] }).ok, false)
  assert.equal(validateWorkflow(null).ok, false)
})

test('evaluateCondition：@路径解析与比较算子，路径不存在为 undefined', () => {
  const ctx = { event: { kind: 'alert', level: 3 }, vars: { s1: { ok: true, count: '7' } } }
  assert.equal(evaluateCondition({ left: '@event.kind', op: 'eq', right: 'alert' }, ctx), true)
  assert.equal(evaluateCondition({ left: '@event.level', op: 'gte', right: 2 }, ctx), true)
  assert.equal(evaluateCondition({ left: '@vars.s1.ok', op: 'truthy' }, ctx), true)
  assert.equal(evaluateCondition({ left: '@vars.s1.count', op: 'eq', right: '7' }, ctx), true)
  assert.equal(evaluateCondition({ left: '@vars.missing.x', op: 'eq', right: undefined }, ctx), true)
  assert.equal(evaluateCondition({ left: 'plain', op: 'ne', right: 'other' }, ctx), true)
  assert.equal(evaluateCondition({ left: '@event.kind', op: 'contains', right: 'ler' }, ctx), true)
  // 未知算子与非法条件一律 false，绝不做动态求值
  assert.equal(evaluateCondition({ left: '1+1', op: 'eval', right: '2' }, ctx), false)
  assert.equal(evaluateCondition('drop table', ctx), false)
  assert.equal(evaluateCondition(null, ctx), false)
})

test('工作流引擎：顺序动作、结果写入 vars、动作失败即整体 failed', async () => {
  const executed = []
  const engine = createWorkflowEngine({
    executeStep: async ({ action, args, stepId }) => {
      executed.push({ action, args, stepId })
      if (action === 'boom') throw Object.assign(new Error('x'), { code: 'tool-failed' })
      return { ok: true, action }
    },
  })
  const result = await engine.run({
    id: 'wf-seq',
    steps: [actionStep('a', 'notify', { message: 'hi' }), actionStep('b', 'get_state')],
  })
  assert.equal(result.ok, true)
  assert.equal(result.status, 'succeeded')
  assert.equal(result.executedSteps, 2)
  assert.deepEqual(result.vars.a, { ok: true, action: 'notify' })
  assert.deepEqual(executed.map((item) => item.stepId), ['a', 'b'])
  const failed = await engine.run({
    id: 'wf-fail',
    steps: [actionStep('a', 'notify'), actionStep('b', 'boom')],
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.error, 'tool-failed')
  assert.deepEqual(failed.vars.b, { ok: false, error: 'tool-failed' })
})

test('工作流引擎：分支按条件选择，@event/@vars 路径可用', async () => {
  const engine = createWorkflowEngine({
    executeStep: async ({ action }) => ({ ok: true, action }),
  })
  const workflow = {
    id: 'wf-branch',
    steps: [
      {
        id: 'route',
        type: 'branch',
        cases: [
          { when: { left: '@event.level', op: 'gte', right: 5 }, steps: [actionStep('high', 'notify')] },
          { when: { left: '@event.level', op: 'gte', right: 1 }, steps: [actionStep('mid', 'notify')] },
        ],
        else: [actionStep('low', 'notify')],
      },
    ],
  }
  const high = await engine.run(workflow, { event: { level: 9 } })
  assert.deepEqual(Object.keys(high.vars), ['high'])
  const mid = await engine.run(workflow, { event: { level: 2 } })
  assert.deepEqual(Object.keys(mid.vars), ['mid'])
  const low = await engine.run(workflow, { event: { level: 0 } })
  assert.deepEqual(Object.keys(low.vars), ['low'])
})

test('工作流引擎：while 循环尊重条件与迭代上限，超限是 stopped 而非无限循环', async () => {
  let polls = 0
  const engine = createWorkflowEngine({
    executeStep: async () => {
      polls += 1
      return { ok: true, polls }
    },
    maxIterations: 5,
  })
  // while 条件在前 3 次为真后变假：循环提前结束，状态仍是 succeeded。
  const workflow = {
    id: 'wf-while',
    steps: [{ id: 'wait', type: 'loop', while: { left: '@vars.wait.polls', op: 'lt', right: 3 }, body: [actionStep('wait', 'poll')] }],
  }
  const done = await engine.run(workflow)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.executedSteps, 4) // 循环块自身 1 次 + 3 次轮询
  // while 恒真：跑满 maxIterations 后 stopped，原因 loop-max-iterations。
  const forever = {
    id: 'wf-forever',
    steps: [{ id: 'spin', type: 'loop', while: { left: true, op: 'truthy' }, body: [actionStep('spin', 'poll')] }],
  }
  const stopped = await engine.run(forever)
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.reason, 'loop-max-iterations')
  assert.equal(stopped.executedSteps, 6) // 循环块自身 1 次 + 上限 5 次迭代
  // times 超过 cap 同样封顶。
  const capped = await engine.run({ id: 'wf-times', steps: [{ id: 'rep', type: 'loop', times: 50, body: [actionStep('rep', 'poll')] }] })
  assert.equal(capped.status, 'stopped')
  assert.equal(capped.reason, 'loop-max-iterations')
})

test('工作流引擎：步数预算、子任务深度与 abort 都是 stopped', async () => {
  const engine = createWorkflowEngine({ executeStep: async () => ({ ok: true }), maxTotalSteps: 3 })
  const budget = await engine.run({
    id: 'wf-budget',
    steps: [actionStep('a', 'x'), actionStep('b', 'x'), actionStep('c', 'x'), actionStep('d', 'x')],
  })
  assert.equal(budget.status, 'stopped')
  assert.equal(budget.reason, 'max-total-steps')
  assert.equal(budget.executedSteps, 3)
  assert.equal(budget.ok, true)

  const nested = {
    id: 'wf-nest0',
    steps: [{ id: 's1', type: 'subtask', workflow: { id: 'wf-nest1', steps: [{ id: 's2', type: 'subtask', workflow: { id: 'wf-nest2', steps: [{ id: 's3', type: 'subtask', workflow: { id: 'wf-nest3', steps: [{ id: 's4', type: 'subtask', workflow: { id: 'wf-nest4', steps: [{ id: 's5', type: 'subtask', workflow: { id: 'wf-nest5', steps: [actionStep('leaf', 'x')] } }] } }] } }] } }] } }],
  }
  const deep = await engine.run(nested)
  assert.equal(deep.status, 'stopped')
  assert.equal(deep.reason, 'max-depth')

  const controller = new AbortController()
  const abortEngine = createWorkflowEngine({ executeStep: async () => ({ ok: true }) })
  controller.abort()
  const aborted = await abortEngine.run({ id: 'wf-abort', steps: [actionStep('a', 'x')] }, { signal: controller.signal })
  assert.equal(aborted.status, 'stopped')
  assert.equal(aborted.reason, 'aborted')
})

test('规则动作 workflow：影子模式只记决策不执行，非法定义记 workflow-invalid', async () => {
  const executed = []
  const mk = (mode, workflow) => [
    { id: `r-${mode ?? 'bad'}`, enabled: true, mode, trigger: { event: 'screen_state' }, conditions: {}, action: { type: 'workflow', workflow } },
  ]
  const shadowEngine = createRuleEngine({
    rulesStore: rulesOf(mk('shadow', { id: 'wf-ok', steps: [actionStep('s1', 'notify')] })),
    notify: async () => {},
    workflowExecute: async ({ action }) => {
      executed.push(action)
      return { ok: true }
    },
  })
  const shadow = await shadowEngine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.deepEqual(executed, [])
  assert.ok(shadow.decisions.some((decision) => decision.ruleId === 'r-shadow' && decision.outcome === 'shadow'))

  const invalidEngine = createRuleEngine({
    rulesStore: rulesOf(mk('execute', { id: 'wf-ok', steps: [{ id: 's1', type: 'nope' }] })),
    notify: async () => {},
    workflowExecute: async ({ action }) => executed.push(action),
  })
  const invalid = await invalidEngine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.ok(invalid.decisions.some((decision) => decision.outcome === 'workflow-invalid'))
  assert.deepEqual(executed, [])
})

test('规则动作 workflow：执行模式逐步调用 workflowExecute，模板先渲染，失败记 workflow-failed', async () => {
  const calls = []
  const rules = [
    {
      id: 'r-wf',
      enabled: true,
      mode: 'execute',
      trigger: { event: 'screen_state' },
      conditions: {},
      action: {
        type: 'workflow',
        workflow: {
          id: 'wf-rule',
          steps: [
            actionStep('s1', 'notify', { message: 'state=$event.state' }),
            actionStep('s2', 'get_state'),
          ],
        },
      },
    },
  ]
  const engine = createRuleEngine({
    rulesStore: rulesOf(rules),
    notify: async () => {},
    workflowExecute: async ({ action, args, rule, event }) => {
      calls.push({ action, args, ruleId: rule.id, state: event.payload?.state })
      return { ok: true, action }
    },
  })
  const result = await engine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.equal(result.accepted, true)
  const decision = result.decisions.find((item) => item.ruleId === 'r-wf')
  assert.equal(decision.outcome, 'workflow-completed')
  assert.equal(decision.executedSteps, 2)
  assert.deepEqual(calls.map((item) => item.action), ['notify', 'get_state'])
  // 模板已在引擎层渲染，且事件正文经过注入转义（这里只是普通文本，原样通过）
  assert.equal(calls[0].args.message, 'state=on')
  assert.equal(calls[0].ruleId, 'r-wf')

  // 注入的执行出口缺失时，动作失败记 workflow-failed，不影响其他规则。
  const brokenEngine = createRuleEngine({
    rulesStore: rulesOf(rules),
    notify: async () => {},
  })
  const broken = await brokenEngine.handle({ event: 'screen_state', payload: { state: 'on' } })
  const brokenDecision = broken.decisions.find((item) => item.ruleId === 'r-wf')
  assert.equal(brokenDecision.outcome, 'workflow-failed')
  assert.equal(brokenDecision.error, 'workflow-execute-unavailable')
})
