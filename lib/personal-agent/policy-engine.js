// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * AutomationGrant 求值（PRD M7-F3，里程碑 3）。
 *
 * 纯函数：输入动作调用请求与规则级授权，输出允许 / 需审批 / 拒绝。
 * 原则（PRD §5.4、§5.5）：
 * - 默认拒绝：未知动作、未知工具、过期或撤销的授权一律拒绝；
 * - 只读动作可长期授权，写入动作逐次审批；
 * - C3（拨号、短信）永远拒绝，授权再宽也不放行；
 * - 会话级 phone mode 的语义不延伸到这里。
 */

import { validateActionInvocation } from './contracts.js'

/** 只读动作：读页面、截图、等界面，不改变手机状态。 */
export const READ_ACTIONS = new Set(['get_ui_tree', 'screenshot', 'observe', 'wait_ui', 'get_state', 'phone_profile'])

/**
 * 写入动作：改变手机或外部世界的状态，需要逐次审批。
 *
 * 组合动作 run_plan 故意不在这里：单条审批只看到 run_plan，看不到内部步骤，
 * 归类为 write 会让审批形同虚设，因此保持 unknown 并默认拒绝。
 */
export const WRITE_ACTIONS = new Set([
  'tap',
  'input_text',
  'swipe',
  'launch_app',
  'back',
  'home',
  'recents',
  'set_brightness',
  'set_volume',
  'show_notification',
  'collect_list',
  'record_start',
  'record_stop',
])

/** C3：高风险不可逆动作，任何自动化都不得执行。 */
export const C3_ACTIONS = new Set(['make_call', 'send_sms'])

/** @returns {'read'|'write'|'c3'|'unknown'} */
export function classifyActionRisk(action) {
  // MCP 工具语义未知：外部副作用不可判定，一律按写入处理（宁可多审批，不可漏审批）。
  if (typeof action === 'string' && action.startsWith('mcp:')) return 'write'
  // 工具名可能带 phone_ 前缀（phone_tap），风险表用能力名（tap）；两种写法等价。
  const name = typeof action === 'string' && action.startsWith('phone_') ? action.slice('phone_'.length) : action
  const candidates = name === action ? [action] : [action, name]
  if (candidates.some((item) => C3_ACTIONS.has(item))) return 'c3'
  if (candidates.some((item) => READ_ACTIONS.has(item))) return 'read'
  if (candidates.some((item) => WRITE_ACTIONS.has(item))) return 'write'
  return 'unknown'
}

/**
 * @param {object} input
 * @param {object} input.invocation validateActionInvocation 的入参（action/args/provenance/runId/stepId/grant）
 * @param {number} [input.now]
 * @returns {{decision:'allow'|'require-approval'|'deny', reason:string, risk:string, invocation?:object}}
 */
export function evaluateActionPolicy({ invocation, now = Date.now() } = {}) {
  // 先按动作名做风险分级：C3 与未知动作必须在授权校验之前就拒绝，
  // 否则错误的 grant 形状会掩盖真正的原因。
  const requested = typeof invocation?.action === 'string' ? invocation.action : ''
  const risk = classifyActionRisk(requested)
  if (risk === 'c3') return { decision: 'deny', reason: 'c3-always-denied', risk }
  if (risk === 'unknown') return { decision: 'deny', reason: 'unknown-action', risk }

  const checked = validateActionInvocation(invocation)
  if (!checked.ok) return { decision: 'deny', reason: checked.error, risk: 'unknown' }
  const normalized = checked.invocation

  const grant = normalized.grant
  if (grant.revokedAt !== undefined) return { decision: 'deny', reason: 'grant-revoked', risk }
  if (grant.expiresAt !== undefined && now >= grant.expiresAt) {
    return { decision: 'deny', reason: 'grant-expired', risk }
  }
  // 数据范围（PRD M4-F6）：grant.dataScope.packages 限定动作可触碰的应用包名；
  // 动作参数里带 packageName 且不在范围内即拒绝，read/write 一视同仁。
  const scopedPackages = grant.dataScope?.packages
  if (Array.isArray(scopedPackages) && scopedPackages.length > 0) {
    const packageName = normalized.args?.packageName ?? normalized.args?.package
    if (typeof packageName === 'string' && packageName !== '' && !scopedPackages.includes(packageName)) {
      return { decision: 'deny', reason: 'package-out-of-scope', risk }
    }
  }
  // contacts 数据范围：未显式声明允许的动作一律不得触碰联系人参数。
  if (grant.dataScope !== undefined && grant.dataScope.contacts !== true) {
    const contactArgs = normalized.args?.contact ?? normalized.args?.contacts
    if (contactArgs !== undefined) return { decision: 'deny', reason: 'contacts-out-of-scope', risk }
  }

  if (risk === 'read') return { decision: 'allow', reason: 'read-allowed', risk, invocation: normalized }
  // 写入动作：授权只代表"允许发起"，执行前仍需逐次审批。
  return { decision: 'require-approval', reason: 'write-requires-approval', risk, invocation: normalized }
}
