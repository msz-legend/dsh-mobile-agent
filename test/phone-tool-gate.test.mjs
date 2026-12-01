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

  // 只开 session-a：追加式语义 —— session-a 手机工具与电脑工具并存（不 deny 任何东西），
  // session-b 未开启则只隐藏手机工具（会话级隔离的核心断言）。
  assert.equal(setPhoneMode('session-a', true), true)
  assert.equal(isPhoneModeOn('session-a'), true)
  assert.equal(isPhoneModeOn('session-b'), false)
  gate.reapply()

  const entryA = restrictions.filter((entry) => entry.agent === 'session-a').at(-1)
  // 追加式：开启时不产生任何 deny，所以 session-a 压根不该被 restrict 过。
  assert.equal(entryA, undefined, 'phone mode ON must not restrict any tool for session-a')
  assert.ok(!restrictions.some((entry) => entry.agent === 'session-a'), 'session-a should never be restricted while phone mode is on')

  const entryB = restrictions.filter((entry) => entry.agent === 'session-b').at(-1)
  assert.ok(entryB, 'session-b should have been restricted')
  assert.ok(entryB.deny.includes('phone_control'), 'off session should hide phone_control')
  assert.ok(entryB.deny.includes('run_plan'), 'off session should hide run_plan')
  assert.ok(!entryB.deny.includes('pwsh'), 'off session should keep pwsh')

  // guard 也按会话判定：开着时任何工具都放行，关着时手机工具被拒。
  const guard = guards[0]
  assert.equal(guard({ name: 'pwsh', agent: agentA }), undefined)
  assert.equal(guard({ name: 'phone_control', agent: agentA }), undefined)
  assert.match(guard({ name: 'phone_control', agent: agentB }), /Phone mode is off/)
  assert.equal(guard({ name: 'pwsh', agent: agentB }), undefined)
  // 没有 agent（旧调用方）一律视为关闭：手机工具必须被拒。
  assert.match(guard({ name: 'phone_control' }), /Phone mode is off/)

  // 切回关闭：session-a 手机工具被隐藏，电脑工具不受影响。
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
