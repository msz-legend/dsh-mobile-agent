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
 *   - personal_agent_act：审批决策、运行取消、收件箱操作、死信重放、停机开关
 */
import { argsDigest } from './action-executor.js'

export const MOBILE_STATE_LIMITS = Object.freeze({
  approvals: 20,
  runs: 10,
  inbox: 10,
  deadLetters: 10,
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
])

const DECISIONS = new Set(['once', 'reject', 'always'])

const safeText = (value, max = MOBILE_STATE_LIMITS.maxText) => {
  if (typeof value !== 'string') return ''
  return value.length > max ? `${value.slice(0, max)}…` : value
}

const safeId = (value) => (typeof value === 'string' && value.trim() !== '' ? value.slice(0, 200) : null)

/**
 * 构造手机端状态快照：只含脱敏摘要字段。
 * 绝不输出事件正文、规则原文、记忆正文、prompt 或密钥配置。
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
  }
}

/**
 * 执行手机端动作。返回 { ok, error? }，不抛异常到 WebSocket 回调。
 */
export function executeMobileAction({ personalAgent, approvals, op, targetId, extra = {}, deviceId }) {
  const id = safeId(targetId)
  if (!ACTION_OPS.has(op)) return { ok: false, error: 'unknown-op' }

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
      sendState(deviceId, requestId, { ok: true })
      return { handled: true, ok: true }
    }
    if (type !== 'personal_agent_act') return { handled: false }

    const ack = executeMobileAction({
      personalAgent,
      approvals,
      op: String(msg.op ?? ''),
      targetId: msg.targetId,
      extra: msg.extra !== null && typeof msg.extra === 'object' ? msg.extra : {},
      deviceId,
    })
    sendState(deviceId, requestId, ack)
    // 动作可能改变审批、运行或收件箱，向所有在线设备推一帧（含当事设备）。
    broadcastState()
    return { handled: true, ...ack }
  }

  return { handleFrame, sendState, broadcastState, buildState: () => buildMobileState({ personalAgent, approvals, now }) }
}

/** 生成手机端审批动作的参数指纹摘要（供自动化 always 规则复用）。 */
export const mobileActionDigest = (action, args) => argsDigest({ action, args })
