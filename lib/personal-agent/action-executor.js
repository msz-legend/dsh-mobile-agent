// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * ActionExecutor（PRD M6-F1/F2，里程碑 3）：副作用的唯一出口。
 *
 * 一次动作调用按固定顺序经过：
 * 1. 策略求值（policy-engine：默认拒绝、C3 永拒、写入需审批）；
 * 2. 审计（决策先落审计链，再执行）；
 * 3. 幂等占位（同一 idempotencyKey 只成功执行一次，重放返回已有结果）；
 * 4. 执行（由注入的 executeAction 完成，手机动作走 planRunner 的审批门）；
 * 5. 结局回写（幂等表 + 审计链）。
 *
 * 本模块不直接调模型、不直接操作手机：所有外部能力都通过注入实现，
 * 单测可以完全在内存里断言全链行为。
 */

import { createHash } from 'node:crypto'

import { evaluateActionPolicy } from './policy-engine.js'

/** 键排序的稳定 JSON，保证同一参数得到同一摘要。 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

export function argsDigest(args) {
  return createHash('sha256').update(stableStringify(args ?? {})).digest('hex').slice(0, 32)
}

/**
 * 审计里只留结果的摘要与长度：工具返回可能带屏幕或通知内容，原始值不落审计链。
 * 幂等重放需要的原始结果仍保存在 action_invocations 表里。
 */
export function summarizeResult(result) {
  if (result === undefined || result === null) return null
  const text = typeof result === 'string' ? result : (JSON.stringify(result) ?? String(result))
  return { digest: argsDigest(text), chars: text.length }
}

/**
 * @param {object} options
 * @param {object} [options.eventStore] 需提供 appendAudit/claimInvocation/completeInvocation
 * @param {(request: object) => Promise<object>} options.executeAction 真正的执行函数
 * @param {() => number} [options.now]
 * @param {(line: string) => void} [options.log]
 * @param {(runId: string, status: 'waiting_approval'|'running') => void} [options.onRunStateChange]
 *   运行进入/退出审批等待时回调；worker 据此释放并发名额（M4-F5）。
 */
export function createActionExecutor({ eventStore, executeAction, now = Date.now, log = () => {}, onRunStateChange = () => {}, automationGrants } = {}) {
  if (typeof executeAction !== 'function') {
    throw Object.assign(new Error('createActionExecutor requires executeAction'), { code: 'invalid-executor' })
  }

  // 状态回调只是尽力而为：观测方出错不能打断真正的执行。
  const notifyRunState = (runId, status) => {
    try {
      onRunStateChange(runId, status)
    } catch (error) {
      log(`action-executor: run state hook failed: ${error?.message ?? error}`)
    }
  }

  const audit = (entry) => {
    try {
      return eventStore?.appendAudit?.(entry) ?? null
    } catch (error) {
      log(`action-executor: audit append failed: ${error?.message ?? error}`)
      return null
    }
  }

  // 正在等待人工审批的调用（仅本进程可见）。重启后在途 run 由 recoverInterrupted 收尾。
  const pending = new Map()
  const pendingApprovals = () => [...pending.values()]

  const execute = async (invocation, { signal, execute: stepExecute } = {}) => {
    // stepExecute：按调用注入的实际执行函数（MCP 工具用）。审批门由 executeAction
    // 的实现负责（手机动作在 planRunner 内弹卡；MCP 的回调先弹卡再调用），
    // 本执行器只负责策略求值、幂等认领与审计留痕。
    const policy = evaluateActionPolicy({ invocation, now: now() })
    const digest = argsDigest(invocation?.args)
    const base = {
      ruleId: invocation?.grant?.ruleId,
      runId: invocation?.runId,
      stepId: invocation?.stepId,
      action: invocation?.action,
      argsDigest: digest,
    }

    if (policy.decision === 'deny') {
      audit({ ...base, actor: 'policy', decision: 'deny', detail: { reason: policy.reason, risk: policy.risk } })
      return { ok: false, decision: 'deny', reason: policy.reason, risk: policy.risk }
    }

    const key = policy.invocation.idempotencyKey
    const claim = eventStore?.claimInvocation?.({
      idempotencyKey: key,
      runId: base.runId,
      stepId: base.stepId,
      action: base.action,
      argsDigest: digest,
    })
    if (claim !== undefined && claim.claimed === false) {
      if (claim.status === 'succeeded') {
        audit({ ...base, actor: 'executor', decision: 'replayed', detail: { idempotencyKey: key } })
        return { ok: true, decision: 'replayed', duplicate: true, result: claim.result }
      }
      audit({ ...base, actor: 'executor', decision: 'deny', detail: { reason: `invocation-${claim.status}`, idempotencyKey: key } })
      return { ok: false, decision: 'deny', reason: `invocation-${claim.status}` }
    }

    // 自动化 always 规则：同 ruleId + action + argsDigest 命中时跳过弹卡，其他安全门不变。
    const autoGrant = policy.decision === 'require-approval'
      ? (automationGrants?.find?.({ ok: true, ruleId: base.ruleId, action: base.action, argsDigest: digest }) ?? null)
      : null
    const autoApproved = autoGrant !== null
    audit({
      ...base,
      actor: 'policy',
      decision: autoApproved ? 'auto-approved' : policy.decision,
      detail: {
        reason: policy.reason,
        risk: policy.risk,
        idempotencyKey: key,
        ...(autoApproved ? { automationGrantId: autoGrant.id } : {}),
      },
    })

    // 审批绑定指纹：run + step + 动作 + 参数，防止批准被挪用到另一次执行。
    const fingerprint = argsDigest(stableStringify({ runId: invocation.runId, stepId: invocation.stepId, action: invocation.action, args: invocation.args }))
    const needsApproval = policy.decision === 'require-approval' && base.runId !== undefined && !autoApproved
    // 审批卡上下文：从 Run Ledger 回查规则与来源事件，只带类型和来源，不带正文。
    const run = eventStore !== undefined && typeof invocation.runId === 'string' ? eventStore.getRun?.(invocation.runId) : null
    const sourceEvent = run === null || run === undefined ? null : eventStore.getEvent?.(run.eventSourceId, run.eventId)
    const trigger = sourceEvent === null || sourceEvent === undefined ? null : `${sourceEvent.type}@${sourceEvent.sourceId}`
    const ruleId = run === null || run === undefined ? null : run.ruleId
    let approvalId
    if (needsApproval) {
      pending.set(key, {
        runId: base.runId,
        stepId: base.stepId,
        action: base.action,
        fingerprint,
        idempotencyKey: key,
        requestedAt: now(),
      })
      approvalId = eventStore?.requestApproval?.({
        runId: base.runId,
        stepId: base.stepId,
        action: base.action,
        argsDigest: digest,
        fingerprint,
        risk: policy.risk,
      })
      eventStore?.appendRunStep?.(base.runId, { kind: 'approval', detail: { action: base.action, idempotencyKey: key } })
      eventStore?.setRunStatus?.(base.runId, 'waiting_approval')
      notifyRunState(base.runId, 'waiting_approval')
    }

    let result
    try {
      result = await (stepExecute ?? executeAction)({
        action: invocation.action,
        args: invocation.args,
        runId: invocation.runId,
        stepId: invocation.stepId,
        grant: invocation.grant,
        risk: policy.risk,
        provenance: invocation.provenance,
        idempotencyKey: key,
        fingerprint,
        ruleId,
        trigger,
        autoApproved,
        signal,
      })
    } catch (error) {
      if (needsApproval) {
        eventStore?.settleApproval?.(approvalId, {
          status: 'failed',
          detail: { error: error?.code ?? 'execution-failed' },
        })
      }
      eventStore?.completeInvocation?.(key, { status: 'failed', result: { error: error?.code ?? 'execution-failed', message: error?.message ?? String(error) } })
      audit({
        ...base,
        actor: 'executor',
        decision: 'failed',
        detail: {
          error: error?.code ?? 'execution-failed',
          messageDigest: argsDigest(String(error?.message ?? error)),
        },
      })
      throw error
    } finally {
      pending.delete(key)
      if (needsApproval) {
        eventStore?.setRunStatus?.(base.runId, 'running')
        notifyRunState(base.runId, 'running')
      }
    }

    const ok = result === undefined || result === null ? true : result.ok !== false && result.status !== 'error'
    if (needsApproval) {
      eventStore?.settleApproval?.(approvalId, { status: 'settled', detail: { ok, result: summarizeResult(result) } })
    }
    eventStore?.completeInvocation?.(key, { status: ok ? 'succeeded' : 'failed', result })
    audit({ ...base, actor: 'executor', decision: ok ? 'executed' : 'failed', detail: { idempotencyKey: key, result: summarizeResult(result) } })
    if (base.runId !== undefined) {
      try {
        eventStore?.appendRunStep?.(base.runId, { kind: 'tool_call', detail: { action: base.action, ok, idempotencyKey: key } })
      } catch {
        /* run 不存在时忽略：审计链才是必留痕的地方。 */
      }
    }
    return { ok, decision: 'executed', result }
  }

  return { execute, pendingApprovals }
}
