// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import { attachPhoneModeStore, setPhoneMode, isPhoneModeOn, registerPhoneToolGate } from '../index.js'
import { createPhoneModeStore } from '../lib/phone-mode-store.js'

function createHarness() {
  const restrictions = []
  const guards = []
  const handlers = new Map()
  const tools = {
    schemas: () => ([
      ['phone_control', { name: 'phone_control' }],
      ['run_plan', { name: 'run_plan' }],
      ['phone_profile', { name: 'phone_profile' }],
      ['pwsh', { name: 'pwsh' }],
      ['read', { name: 'read' }],
      ['write', { name: 'write' }],
    ]),
    guard: (fn) => {
      guards.push(fn)
      return () => {}
    },
  }
  const makeAgent = (id) => {
    const scoped = {
      restrict: ({ deny }) => {
        restrictions.push({ agent: id, deny })
        return () => {}
      },
    }
    return { id, ctx: { get: (name) => (name === 'tools' ? scoped : undefined) } }
  }
  const agentA = makeAgent('session-a')
  const agentB = makeAgent('session-b')
  const ctx = {
    tools,
    get: (name) => {
      if (name === 'tools') return tools
      if (name === 'agents') return { list: () => [agentA, agentB] }
      return undefined
    },
    on: (event, handler) => {
      handlers.set(event, handler)
      return () => {}
    },
    inject: (deps, callback) => {
      if (deps.includes('tools')) callback({ tools })
    },
  }
  const gate = registerPhoneToolGate(ctx, () => {})
  return { gate, agentA, agentB, restrictions, guards, handlers, setCurrentAgent: (a) => { currentAgent = a } }
}

try {
  // 纯内存状态源（不落盘）：测试专用，替代旧的全局 phoneMode.enabled。
  attachPhoneModeStore(createPhoneModeStore({}))
  const { gate, agentA, agentB, restrictions, guards, setCurrentAgent } = createHarness()

  // 只开 session-a：session-a 只留手机工具，session-b 保持电脑工具（会话级隔离的核心断言）。
  assert.equal(setPhoneMode('session-a', true), true)
  assert.equal(isPhoneModeOn('session-a'), true)
  assert.equal(isPhoneModeOn('session-b'), false)
  gate.reapply()

  const entryA = restrictions.filter((entry) => entry.agent === 'session-a').at(-1)
  assert.ok(entryA, 'session-a should have been restricted')
  assert.ok(entryA.deny.includes('pwsh'), 'phone mode should hide pwsh for session-a')
  assert.ok(entryA.deny.includes('read'), 'phone mode should hide read for session-a')
  assert.ok(!entryA.deny.includes('phone_control'), 'phone mode should keep phone_control for session-a')
  assert.ok(!entryA.deny.includes('run_plan'), 'phone mode should keep run_plan for session-a')

  const entryB = restrictions.filter((entry) => entry.agent === 'session-b').at(-1)
  assert.ok(entryB, 'session-b should have been restricted')
  assert.ok(entryB.deny.includes('phone_control'), 'off session should hide phone_control')
  assert.ok(entryB.deny.includes('run_plan'), 'off session should hide run_plan')
  assert.ok(!entryB.deny.includes('pwsh'), 'off session should keep pwsh')

  // guard 也按会话判定：session-a 开、session-b 关。
  const guard = guards[0]
  assert.match(guard({ name: 'pwsh', agent: agentA }), /Phone mode is on/)
  assert.equal(guard({ name: 'phone_control', agent: agentA }), undefined)
  assert.match(guard({ name: 'phone_control', agent: agentB }), /Phone mode is off/)
  assert.equal(guard({ name: 'pwsh', agent: agentB }), undefined)
  // 没有 agent（旧调用方）一律视为关闭：手机工具必须被拒。
  assert.match(guard({ name: 'phone_control' }), /Phone mode is off/)

  // 切回关闭：session-a 恢复电脑工具。
  assert.equal(setPhoneMode('session-a', false), false)
  gate.reapply()
  const entryA2 = restrictions.filter((entry) => entry.agent === 'session-a').at(-1)
  assert.ok(entryA2.deny.includes('phone_control'), 'off mode should hide phone_control for session-a')
  assert.ok(entryA2.deny.includes('run_plan'), 'off mode should hide run_plan for session-a')
  assert.ok(!entryA2.deny.includes('pwsh'), 'off mode should keep pwsh for session-a')
  assert.match(guard({ name: 'phone_control', agent: agentA }), /Phone mode is off/)

  // 同一 deny 集合不重复叠加 restriction，避免每步泄漏一个 mask。
    const countA = restrictions.filter((entry) => entry.agent === 'session-a').length
  gate.reapply()
  assert.equal(restrictions.filter((entry) => entry.agent === 'session-a').length, countA)

  // 空 sessionId 拒绝切换（不再退回全局）。
  assert.equal(setPhoneMode('', true), false)
  assert.equal(isPhoneModeOn(''), false)

  gate.dispose()
  console.log('PASS phone-tool-gate (session-scoped)')
} finally {
  attachPhoneModeStore(null)
}
