import assert from 'node:assert/strict'
import { phoneMode, registerPhoneToolGate } from '../index.js'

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
  const agentTools = {
    restrict: ({ deny }) => {
      restrictions.push(deny)
      return () => {}
    },
  }
  const agent = { ctx: { get: (name) => (name === 'tools' ? agentTools : undefined) } }
  const ctx = {
    tools,
    get: (name) => {
      if (name === 'tools') return tools
      if (name === 'agents') return { list: () => [agent] }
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
  return { gate, agent, restrictions, guards, handlers }
}

const previous = phoneMode.enabled
try {
  const { gate, agent, restrictions, guards } = createHarness()

  phoneMode.enabled = true
  gate.reapply()
  let last = restrictions.at(-1) ?? []
  assert.ok(last.includes('pwsh'), 'phone mode should hide pwsh')
  assert.ok(last.includes('read'), 'phone mode should hide read')
  assert.ok(!last.includes('phone_control'), 'phone mode should keep phone_control')
  assert.ok(!last.includes('run_plan'), 'phone mode should keep run_plan')

  const guard = guards[0]
  assert.match(guard({ name: 'pwsh', agent }), /Phone mode is on/)
  assert.equal(guard({ name: 'phone_control', agent }), undefined)

  phoneMode.enabled = false
  gate.reapply()
  last = restrictions.at(-1) ?? []
  assert.ok(last.includes('phone_control'), 'off mode should hide phone_control')
  assert.ok(last.includes('run_plan'), 'off mode should hide run_plan')
  assert.ok(!last.includes('pwsh'), 'off mode should keep pwsh')
  assert.match(guard({ name: 'phone_control', agent }), /Phone mode is off/)

  // 同一 deny 集合不重复叠加 restriction，避免每步泄漏一个 mask。
  const count = restrictions.length
  gate.reapply()
  assert.equal(restrictions.length, count)

  gate.dispose()
  console.log('PASS phone-tool-gate')
} finally {
  phoneMode.enabled = previous
}
