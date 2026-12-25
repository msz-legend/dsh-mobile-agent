// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 手机端个人智能体页的 PC 侧数据面适配层。
 *
 * 管理面 /personal-agent/* 保持 loopback-only；手机只经已认证的 WebSocket 控制通道
 * 读写脱敏后的状态摘要，以及执行受控的动作。这里不做鉴权：鉴权由 control-plane 的
 * 已认证连接负责，帧内任何自报 deviceId 都不被信任。
 *
 * 帧类型（见 docs/design/MOBILE-PERSONAL-AGENT-UI-PROPOSAL.md ch. 6）：
 *   - personal_agent_state_request：请求一次状态快照
 *   - personal_agent_state：状态快照与动作回执
 *   - personal_agent_act：审批决策、运行取消、收件箱操作、死信重放、停机开关、
 *     规则管理（新建/编辑、启停、删除）
 */
import { randomBytes } from 'node:crypto'
import { argsDigest } from './action-executor.js'

export const MOBILE_STATE_LIMITS = Object.freeze({
  approvals: 20,
  runs: 10,
  inbox: 10,
  deadLetters: 10,
  rules: 30,
  steps: 12,
  maxText: 400,
})

const ACTION_OPS = new Set([
  'approval_decide',
  'run_cancel',
  'inbox_read',
  'inbox_dismiss',
  'job_replay',
  'kill_switch',
  'rule_save',
  'rule_toggle',
  'rule_delete',
])

const DECISIONS = new Set(['once', 'reject', 'always'])

const safeText = (value, max = MOBILE_STATE_LIMITS.maxText) => {
  if (typeof value !== 'string') return ''
  return value.length > max ? `${value.slice(0, max)}…` : value
}

const safeId = (value) => (typeof value === 'string' && value.trim() !== '' ? value.slice(0, 200) : null)

/** 新规则的 id：phone-<时间 base36>-<随机 hex>，符合 rules-store 的 id 规则。 */
const newRuleId = () => `phone-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`

/**
 * 构造手机端状态快照：只含脱敏摘要字段。
 * 绝不输出事件正文、记忆正文、技能/工作流原文或密钥配置。
 * 例外：自动化规则（用户自己写的配置）随 state 下发，供手机端编辑；只走已认证通道。
 */
export function buildMobileState({ personalAgent, approvals, now = Date.now } = {}) {
  const health = typeof personalAgent?.health === 'function' ? personalAgent.health() : {}
  const listApprovals = typeof personalAgent?.listApprovals === 'function'
    ? personalAgent.listApprovals({ status: 'pending', limit: MOBILE_STATE_LIMITS.approvals })
    : []
  const runs = typeof personalAgent?.listRuns === 'function'
    ? personalAgent.listRuns({ limit: MOBILE_STATE_LIMITS.runs })
    : []
  const inbox = typeof personalAgent?.listInbox === 'function'
    ? personalAgent.listInbox({ limit: MOBILE_STATE_LIMITS.inbox })
    : []
  const jobs = typeof personalAgent?.listJobs === 'function'
    ? personalAgent.listJobs({ status: 'dead', limit: MOBILE_STATE_LIMITS.deadLetters })
    : []
  const approvalRecords = typeof approvals?.pending === 'function' ? approvals.pending() : []
  const approvalById = new Map(approvalRecords.map((item) => [item?.requestId, item]))
  const listRunSteps = typeof personalAgent?.listRunSteps === 'function' ? personalAgent.listRunSteps : null
  const configuredRules = typeof personalAgent?.listRulesSync === 'function' ? personalAgent.listRulesSync() : []

  // 步骤只保留结构化摘要字段，不复制详情里的任意文本，避免正文经数据面泄漏。
  const safeSteps = (runId) => {
    if (listRunSteps === null) return []
    try {
      return listRunSteps(runId).slice(0, MOBILE_STATE_LIMITS.steps).map((step) => ({
        seq: Number.isFinite(step?.seq) ? step.seq : null,
        kind: safeText(step?.kind, 40),
        tool: safeId(step?.detail?.tool),
        step: Number.isFinite(step?.detail?.step) ? step.detail.step : null,
        call: Number.isFinite(step?.detail?.call) ? step.detail.call : null,
        argsDigest: safeText(step?.detail?.argsDigest, 64) || null,
        error: safeText(step?.detail?.error, 80) || null,
        at: Number.isFinite(step?.at) ? step.at : null,
      }))
    } catch {
      return []
    }
  }

  return {
    type: 'personal_agent_state',
    generatedAt: now(),
    health: {
      ok: health.ok === true,
      killSwitch: health.killSwitch === true,
      pendingApprovals: Number(health.pendingApprovals) || approvalRecords.length || 0,
      inboxUnread: Number(health.inboxUnread) || 0,
      deadLetters: Number(health.deadLetters) || 0,
    },
    approvals: listApprovals.map((item) => ({
      id: safeId(item?.id),
      action: safeText(item?.action, 80),
      status: safeText(item?.status, 40),
      requestedAt: item?.requestedAt ?? null,
      risk: safeText(approvalById.get(item?.id)?.risk, 20) || null,
      ruleId: safeId(approvalById.get(item?.id)?.ruleId),
      triggerSource: safeText(approvalById.get(item?.id)?.trigger, 60) || null,
      expiresAt: Number.isFinite(approvalById.get(item?.id)?.expiresAt) ? approvalById.get(item?.id).expiresAt : null,
      automation: approvalById.get(item?.id)?.automation === true,
      noAlways: approvalById.get(item?.id)?.noAlways === true,
    })),
    runs: runs.map((item) => ({
      id: safeId(item?.id),
      status: safeText(item?.status, 40),
      ruleId: safeId(item?.ruleId),
      model: safeText(item?.model, 80),
      startedAt: item?.startedAt ?? null,
      finishedAt: item?.finishedAt ?? null,
      latencyMs: Number.isFinite(item?.latencyMs) ? item.latencyMs : null,
      inputTokens: Number.isFinite(item?.inputTokens) ? item.inputTokens : null,
      outputTokens: Number.isFinite(item?.outputTokens) ? item.outputTokens : null,
      steps: safeSteps(item?.id),
    })),
    inbox: inbox.map((item) => ({
      id: safeId(item?.id),
      kind: safeText(item?.kind, 40),
      title: safeText(item?.title, 120),
      priority: Number.isFinite(item?.priority) ? item.priority : 0,
      status: safeText(item?.status, 40),
      createdAt: item?.createdAt ?? null,
    })),
    deadLetters: jobs.map((item) => ({
      id: safeId(item?.id),
      jobType: safeText(item?.jobType, 40),
      errorCode: safeText(item?.errorCode, 80),
      attempts: Number.isFinite(item?.attempts) ? item.attempts : null,
      createdAt: item?.createdAt ?? null,
    })),
    // 规则是用户的配置（不是事件正文），手机端需要完整对象做编辑：保留未知字段，
    // 修改时只改暴露给表单的字段，其余原样回传，避免手机保存一次丢一次配置。
    rules: (Array.isArray(configuredRules) ? configuredRules : [])
      .filter((rule) => safeId(rule?.id) !== null)
      .slice(0, MOBILE_STATE_LIMITS.rules)
      .map((rule) => ({ ...rule, id: safeId(rule.id), name: safeText(rule.name, 80) || safeId(rule.id) })),
  }
}

/**
 * 执行手机端动作。返回 { ok, error? }，不抛异常到 WebSocket 回调。
 */
export function executeMobileAction({ personalAgent, approvals, op, targetId, extra = {}, deviceId }) {
  const id = safeId(targetId)
  if (!ACTION_OPS.has(op)) return { ok: false, error: 'unknown-op' }
  const ruleExtra = extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}

  if (op === 'approval_decide') {
    if (id === null) return { ok: false, error: 'invalid-target' }
    const decision = safeText(extra.decision, 20)
    // 「始终允许」由 approval-bridge 判定：仅自动化审批卡在有界白名单内可记忆，
    // 交互式 phone_control 仍恒拒，伪 always 无法绕过逐次审批。
    if (!DECISIONS.has(decision)) return { ok: false, error: 'invalid-decision' }
    const result = approvals?.decide ? approvals.decide({ requestId: id, decision, deviceId }) : { ok: false, error: 'approval-unavailable' }
    return result?.ok === true ? { ok: true } : { ok: false, error: result?.error ?? 'approval-failed' }
  }

  // kill_switch 不需要 targetId，使用 extra.enabled 严格布尔值。
  if (op === 'kill_switch') {
    if (typeof extra.enabled !== 'boolean') return { ok: false, error: 'enabled-must-be-boolean' }
    const result = personalAgent?.setKillSwitch?.(extra.enabled)
    return result?.ok === true ? { ok: true } : { ok: false, error: 'kill-switch-failed' }
  }

  // 规则管理（手机端建规则）：只经这里暴露 upsert/toggle/remove 三个已有门面，
  // 合法性由 rules-store.validateRule 把关（含 C3 拦截、make_call/send_sms 禁写）。
  if (op === 'rule_save') {
    if (typeof personalAgent?.upsertRule !== 'function') return Promise.resolve({ ok: false, error: 'rule-admin-unavailable' })
    const input = ruleExtra.rule
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return Promise.resolve({ ok: false, error: 'invalid-rule' })
    }
    const rule = { ...input }
    // 手机端新建规则不带 id，由 PC 生成；编辑已有规则时沿用原 id（覆盖更新）。
    if (rule.id === undefined || rule.id === null || rule.id === '') rule.id = newRuleId()
    return Promise.resolve()
      .then(() => personalAgent.upsertRule(rule))
      .then((result) => (result?.ok === true
        ? { ok: true, ruleId: result.rule?.id ?? rule.id }
        : { ok: false, error: result?.error ?? 'rule-save-failed' }))
      .catch(() => ({ ok: false, error: 'rule-save-failed' }))
  }
  if (op === 'rule_toggle') {
    if (id === null) return { ok: false, error: 'invalid-target' }
    if (typeof ruleExtra.enabled !== 'boolean') return { ok: false, error: 'enabled-must-be-boolean' }
    if (typeof personalAgent?.setRuleEnabled !== 'function') return { ok: false, error: 'rule-admin-unavailable' }
    return Promise.resolve()
      .then(() => personalAgent.setRuleEnabled(id, ruleExtra.enabled))
      .then((result) => (result?.ok === true ? { ok: true } : { ok: false, error: result?.error ?? 'rule-toggle-failed' }))
      .catch(() => ({ ok: false, error: 'rule-toggle-failed' }))
  }
  if (op === 'rule_delete') {
    if (id === null) return { ok: false, error: 'invalid-target' }
    if (typeof personalAgent?.removeRule !== 'function') return { ok: false, error: 'rule-admin-unavailable' }
    return Promise.resolve()
      .then(() => personalAgent.removeRule(id))
      .then((removed) => (Number(removed) > 0 ? { ok: true } : { ok: false, error: 'rule-not-found' }))
      .catch(() => ({ ok: false, error: 'rule-delete-failed' }))
  }

  if (id === null) return { ok: false, error: 'invalid-target' }
  if (op === 'run_cancel') {
    const result = personalAgent?.cancelRun?.(id)
    return result?.ok === true ? { ok: true } : { ok: false, error: result?.error ?? 'cancel-failed' }
  }
  if (op === 'inbox_read') {
    return personalAgent?.markInboxRead?.(id) === true ? { ok: true } : { ok: false, error: 'inbox-not-found' }
  }
  if (op === 'inbox_dismiss') {
    return personalAgent?.dismissInboxItem?.(id) === true ? { ok: true } : { ok: false, error: 'inbox-not-found' }
  }
  if (op === 'job_replay') {
    return personalAgent?.replayJob?.(id) === true ? { ok: true } : { ok: false, error: 'job-not-replayable' }
  }
  return { ok: false, error: 'unknown-op' }
}

/**
 * 创建数据面桥接。
 * @param {object} deps - { personalAgent, approvals, send(deviceId, frame), onlineDeviceIds(), log, now }
 */
export function createMobilePersonalAgentBridge({ personalAgent, approvals, send, onlineDeviceIds, log = () => {}, now = Date.now }) {
  const sendFrame = (deviceId, frame) => {
    if (typeof send !== 'function' || typeof deviceId !== 'string') return false
    try {
      send(deviceId, frame)
      return true
    } catch (error) {
      log(`mobile-personal-agent: send to ${deviceId} failed: ${error?.message ?? error}`)
      return false
    }
  }

  const sendState = (deviceId, ackRequestId = null, ack = null) => {
    const state = buildMobileState({ personalAgent, approvals, now })
    if (ackRequestId !== null) state.ackRequestId = ackRequestId
    if (ack !== null) {
      state.ok = ack.ok
      if (ack.error !== undefined) state.error = ack.error
    }
    return sendFrame(deviceId, state)
  }

  const broadcastState = () => {
    const ids = typeof onlineDeviceIds === 'function' ? onlineDeviceIds() : []
    for (const deviceId of ids) sendState(deviceId)
    return ids.length
  }

  const handleFrame = async (deviceId, msg) => {
    const type = String(msg?.type ?? '')
    const requestId = safeId(msg?.requestId)
    if (type === 'personal_agent_state_request') {
      // 规则是懒加载的：手机端首次要状态前先确保规则已读入，peek 才能给出完整快照。
      try {
        if (typeof personalAgent?.listRules === 'function') await personalAgent.listRules()
      } catch (error) {
        log(`mobile-personal-agent: rules load failed: ${error?.message ?? error}`)
      }
      sendState(deviceId, requestId, { ok: true })
      return { handled: true, ok: true }
    }
    if (type !== 'personal_agent_act') return { handled: false }

    // 规则保存/启停/删除落盘是异步的，等它完成再回执与广播，手机端才能看到最新规则。
    let ack
    try {
      ack = await executeMobileAction({
        personalAgent,
        approvals,
        op: String(msg.op ?? ''),
        targetId: msg.targetId,
        extra: msg.extra !== null && typeof msg.extra === 'object' ? msg.extra : {},
        deviceId,
      })
    } catch (error) {
      log(`mobile-personal-agent: action failed: ${error?.message ?? error}`)
      ack = { ok: false, error: 'action-failed' }
    }
    sendState(deviceId, requestId, ack)
    // 动作可能改变审批、运行或收件箱，向所有在线设备推一帧（含当事设备）。
    broadcastState()
    return { handled: true, ...ack }
  }

  return { handleFrame, sendState, broadcastState, buildState: () => buildMobileState({ personalAgent, approvals, now }) }
}

/** 生成手机端审批动作的参数指纹摘要（供自动化 always 规则复用）。 */
export const mobileActionDigest = (action, args) => argsDigest({ action, args })
