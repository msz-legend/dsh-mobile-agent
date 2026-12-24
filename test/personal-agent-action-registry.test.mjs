// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createActionRegistry } from '../lib/personal-agent/action-registry.js'
import { createRuleEngine } from '../lib/personal-agent/rule-engine.js'

const rulesOf = (list) => ({
  listEnabled: () => list.filter((rule) => rule.enabled !== false),
  list: () => list,
  get: (id) => list.find((rule) => rule.id === id),
})

test('动作注册表：登记、查询、覆盖与非法输入', () => {
  const registry = createActionRegistry({ notify: () => {} })
  assert.deepEqual(registry.list(), ['notify'])
  assert.equal(registry.has('notify'), true)

  const handler = async () => {}
  registry.set('custom', handler)
  assert.equal(registry.get('custom'), handler)

  assert.throws(() => registry.set('bad', null), /invalid-action/)
  assert.throws(() => registry.set('', handler), /invalid-action/)
  assert.equal(registry.get('missing'), undefined)
})

test('引擎按注册表分发动作，外部可覆盖内置动作，未知动作只记决策', async () => {
  const calls = []
  const rules = [
    {
      id: 'r-notify',
      enabled: true,
      mode: 'execute',
      trigger: { event: 'screen_state' },
      conditions: {},
      action: { type: 'notify', title: 'x', body: 'y' },
    },
    {
      id: 'r-unknown',
      enabled: true,
      mode: 'execute',
      trigger: { event: 'screen_state' },
      conditions: {},
      action: { type: 'not-a-real-action' },
    },
  ]
  const engine = createRuleEngine({
    rulesStore: rulesOf(rules),
    notify: async () => {},
    actions: {
      notify: async ({ rule }) => {
        calls.push(rule.id)
      },
    },
  })

  const result = await engine.handle({ event: 'screen_state', payload: { state: 'on' } })
  assert.equal(result.accepted, true)
  assert.deepEqual(calls, ['r-notify'])
  assert.ok(result.decisions.some((decision) => decision.outcome === 'unsupported-action'))
})
