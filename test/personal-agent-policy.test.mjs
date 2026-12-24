// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * AutomationGrant 求值用例：默认拒绝、只读放行、写入需审批、C3 永拒、过期/撤销拒绝。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { classifyActionRisk, evaluateActionPolicy } from '../lib/personal-agent/policy-engine.js'
import { PHONE_CONTROL_SCHEMA } from '../lib/phone-control.js'

const grant = (overrides = {}) => ({
  grantId: 'grant-1',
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

test('风险分级：只读、写入、C3 与未知动作', () => {
  assert.equal(classifyActionRisk('get_ui_tree'), 'read')
  assert.equal(classifyActionRisk('tap'), 'write')
  assert.equal(classifyActionRisk('make_call'), 'c3')
  assert.equal(classifyActionRisk('send_sms'), 'c3')
  assert.equal(classifyActionRisk('format_disk'), 'unknown')
  // MCP 工具语义未知，一律按写入处理（宁可多审批，不可漏审批）。
  assert.equal(classifyActionRisk('mcp:demo:echo'), 'write')
  assert.equal(classifyActionRisk('mcp:search:web'), 'write')
})

test('风险分级覆盖 phone_control 的全部真实能力，不包含不存在的动作', () => {
  // 组合动作看不到内部步骤，策略上故意保持未知并拒绝。
  const deliberatelyDenied = new Set(['run_plan'])
  for (const action of PHONE_CONTROL_SCHEMA.inputSchema.properties.action.enum) {
    if (deliberatelyDenied.has(action)) {
      assert.equal(classifyActionRisk(action), 'unknown', action)
      continue
    }
    assert.notEqual(classifyActionRisk(action), 'unknown', action)
  }
  // 曾经列在写入集合里但并非真实能力，防止再次误以为它们可执行。
  assert.equal(classifyActionRisk('open_dialer'), 'unknown')
  assert.equal(classifyActionRisk('open_sms_composer'), 'unknown')
})

test('数据范围：packages 白名单外的包名拒绝，范围内放行（PRD M4-F6）', () => {
  const scoped = invocation({
    grant: grant({ dataScope: { packages: ['com.example.app'] } }),
  })
  assert.equal(evaluateActionPolicy({ invocation: scoped }).decision, 'allow')
  const outside = invocation({
    grant: grant({ dataScope: { packages: ['com.example.app'] } }),
  })
  outside.args = { packageName: 'com.evil.app' }
  const verdict = evaluateActionPolicy({ invocation: outside })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.reason, 'package-out-of-scope')
  // launch_app 用 package 参数同样受限；范围内只是照常进入写入审批，不越权放行。
  const launch = invocation({
    action: 'launch_app',
    args: { package: 'com.example.app' },
    grant: grant({ allowedActions: ['get_ui_tree', 'launch_app'], dataScope: { packages: ['com.example.app'] } }),
  })
  assert.equal(evaluateActionPolicy({ invocation: launch }).reason, 'write-requires-approval')
  const launchOutside = invocation({
    action: 'launch_app',
    args: { package: 'com.evil.app' },
    grant: grant({ allowedActions: ['get_ui_tree', 'launch_app'], dataScope: { packages: ['com.example.app'] } }),
  })
  assert.equal(evaluateActionPolicy({ invocation: launchOutside }).reason, 'package-out-of-scope')
})

test('数据范围：contacts 未声明允许时带联系人参数的动作拒绝', () => {
  const withContact = invocation({ grant: grant({ dataScope: {} }) })
  withContact.args = { contact: '张三' }
  const verdict = evaluateActionPolicy({ invocation: withContact })
  assert.equal(verdict.decision, 'deny')
  assert.equal(verdict.reason, 'contacts-out-of-scope')
  // 显式声明 contacts: true 后放行（仍按风险分级走审批）。
  const allowedContact = invocation({ grant: grant({ dataScope: { contacts: true } }) })
  allowedContact.args = { contact: '张三' }
  assert.equal(evaluateActionPolicy({ invocation: allowedContact }).decision, 'allow')
})

test('风险分级：phone_ 前缀的真实工具名与能力名等价', () => {
  for (const name of ['phone_get_state', 'phone_get_ui_tree', 'phone_screenshot', 'phone_observe', 'phone_wait_ui', 'phone_profile']) {
    assert.equal(classifyActionRisk(name), 'read', name)
  }
  for (const name of ['phone_tap', 'phone_input_text', 'phone_swipe', 'phone_launch_app', 'phone_back', 'phone_home', 'phone_recents', 'phone_set_brightness', 'phone_set_volume', 'phone_show_notification']) {
    assert.equal(classifyActionRisk(name), 'write', name)
  }
  assert.equal(classifyActionRisk('phone_make_call'), 'c3')
  assert.equal(classifyActionRisk('phone_send_sms'), 'c3')
  // 组合型与学习型工具没有单独的审批语义，默认拒绝。
  for (const name of ['phone_control', 'phone_flow', 'run_plan', 'phone_learn', 'skill_run']) {
    assert.equal(classifyActionRisk(name), 'unknown', name)
  }
})

test('只读动作在有效授权下直接放行', () => {
  const result = evaluateActionPolicy({ invocation: invocation(), now: 1000 })
  assert.equal(result.decision, 'allow')
  assert.equal(result.reason, 'read-allowed')
})

test('写入动作需要逐次审批', () => {
  const result = evaluateActionPolicy({ invocation: invocation({ action: 'tap' }), now: 1000 })
  assert.equal(result.decision, 'require-approval')
  assert.equal(result.risk, 'write')
  assert.equal(result.invocation.idempotencyKey, 'run-1:0:tap')
})

test('C3 即使写进授权也永远拒绝', () => {
  const result = evaluateActionPolicy({ invocation: invocation({ action: 'make_call' }), now: 1000 })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'c3-always-denied')
})

test('未知动作默认拒绝', () => {
  const result = evaluateActionPolicy({ invocation: invocation({ action: 'format_disk' }), now: 1000 })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'unknown-action')
})

test('过期的授权拒绝，未过期的放行', () => {
  const expiring = invocation({ grant: grant({ expiresAt: 2000 }) })
  assert.equal(evaluateActionPolicy({ invocation: expiring, now: 1999 }).decision, 'allow')
  const expired = evaluateActionPolicy({ invocation: expiring, now: 2000 })
  assert.equal(expired.decision, 'deny')
  assert.equal(expired.reason, 'grant-expired')
})

test('已撤销的授权拒绝', () => {
  const result = evaluateActionPolicy({ invocation: invocation({ grant: grant({ revokedAt: 500 }) }), now: 1000 })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'grant-revoked')
})

test('动作不在授权范围内拒绝', () => {
  const result = evaluateActionPolicy({
    invocation: invocation({ action: 'input_text', grant: grant({ allowedActions: ['get_ui_tree'] }) }),
    now: 1000,
  })
  assert.equal(result.decision, 'deny')
  assert.equal(result.reason, 'action-not-in-grant')
})
