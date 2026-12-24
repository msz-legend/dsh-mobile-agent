// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Personal Agent 运行契约（里程碑 0 冻结版）。
 *
 * 这里只放「形状与不变量」，不放执行逻辑：
 * - RunRecord：一次模型任务运行的账本记录（runs 表一行的 JSON 形态）；
 * - ActionInvocation：提交给 ActionExecutor 的动作请求；
 * - AutomationGrant：规则级授权的最小形状（完整策略求值在 M7 实现）。
 *
 * 约束：
 * 1. 全部是纯函数，不读时钟、不读环境、不落盘，可在 JVM/单测里全量覆盖；
 * 2. 校验失败一律返回 {ok:false,error}，不抛异常（与 rules-store 的先例一致）；
 * 3. 字段只增不改：向后兼容的追加允许，重命名/改变语义必须升版本。
 */

/** runs.status 的完整取值（PRD M4-F4 状态机）。 */
export const RUN_STATUSES = new Set([
  'queued',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
])

/** 终态：进入后不再变化，恢复扫描必须跳过。 */
export const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])

/** 执行后端：b0 = 插件内单轮 LLM；a = 宿主 agent 会话（spike 通过后才启用）。 */
export const RUN_BACKENDS = new Set(['b0', 'a'])

export const RUN_TRIGGER_SOURCES = new Set(['rule', 'schedule', 'manual'])

/** 动作请求的来源：规则动作、模型工具调用、外部连接器。 */
export const ACTION_PROVENANCES = new Set(['rule', 'model', 'connector'])

export const RUN_STEP_KINDS = new Set(['model_call', 'tool_call', 'approval'])

const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{3,119}$/
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const asName = (value) => (typeof value === 'string' && NAME_RE.test(value) ? value : undefined)

const asRunId = (value) => (typeof value === 'string' && RUN_ID_RE.test(value) ? value : undefined)

const asNonNegative = (value) => (Number.isFinite(value) && value >= 0 ? value : undefined)

/**
 * 动作幂等键：同一 run 的同一步同一动作必须得到同一个键，
 * 不同参数不改键（是否需要重跑由 postcondition 判定，不由键判定）。
 * 三段都合法才返回字符串，否则返回 null，由调用方按非法请求拒绝。
 */
export function actionIdempotencyKey(runId, stepId, action) {
  const run = asRunId(runId)
  const step = Number.isInteger(stepId) && stepId >= 0 ? stepId : undefined
  const act = asName(action)
  if (run === undefined || step === undefined || act === undefined) return null
  return `${run}:${step}:${act}`
}

/** 校验 Authorization 的最小形状；完整授权语义由 policy-engine（M7）求值。 */
export function validateGrantShape(grant) {
  if (!isPlainObject(grant)) return { ok: false, error: 'grant-must-be-object' }
  const grantId = asName(grant.grantId)
  if (grantId === undefined) return { ok: false, error: 'invalid-grant-id' }
  const ruleId = asName(grant.ruleId)
  if (ruleId === undefined) return { ok: false, error: 'invalid-grant-rule-id' }
  if (!Array.isArray(grant.allowedActions) || grant.allowedActions.length === 0) {
    return { ok: false, error: 'grant-requires-allowed-actions' }
  }
  const allowedActions = []
  for (const action of grant.allowedActions) {
    const name = asName(action)
    if (name === undefined) return { ok: false, error: 'invalid-grant-action' }
    if (!allowedActions.includes(name)) allowedActions.push(name)
  }
  if (grant.expiresAt !== undefined && asNonNegative(grant.expiresAt) === undefined) {
    return { ok: false, error: 'invalid-grant-expiry' }
  }
  // 数据范围（PRD M4-F6）：可选 { packages?: string[], contacts?: boolean }，
  // packages 限定动作可触碰的应用包名，contacts 声明是否允许触碰联系人数据。
  let dataScope
  if (grant.dataScope !== undefined) {
    if (!isPlainObject(grant.dataScope)) return { ok: false, error: 'invalid-grant-data-scope' }
    const packages = []
    if (grant.dataScope.packages !== undefined) {
      if (!Array.isArray(grant.dataScope.packages) || grant.dataScope.packages.length === 0) {
        return { ok: false, error: 'invalid-grant-data-scope' }
      }
      for (const pkg of grant.dataScope.packages) {
        const name = asName(pkg)
        if (name === undefined) return { ok: false, error: 'invalid-grant-data-scope' }
        if (!packages.includes(name)) packages.push(name)
      }
    }
    if (grant.dataScope.contacts !== undefined && typeof grant.dataScope.contacts !== 'boolean') {
      return { ok: false, error: 'invalid-grant-data-scope' }
    }
    dataScope = { packages, contacts: grant.dataScope.contacts === true }
  }
  return {
    ok: true,
    grant: {
      grantId,
      ruleId,
      ruleRevision: Number.isInteger(grant.ruleRevision) && grant.ruleRevision > 0 ? grant.ruleRevision : 1,
      allowedActions,
      expiresAt: asNonNegative(grant.expiresAt),
      revokedAt: asNonNegative(grant.revokedAt),
      dataScope,
    },
  }
}

/**
 * 动作调用请求。args 必须是普通对象（避免字符串/数组走 schema 缝隙）；
 * grant 必须是合法形状且在有效期内（过期判断由 policy-engine 做，这里只验形状）。
 */
export function validateActionInvocation(invocation) {
  if (!isPlainObject(invocation)) return { ok: false, error: 'invocation-must-be-object' }
  const action = asName(invocation.action)
  if (action === undefined) return { ok: false, error: 'invalid-action-name' }
  if (!isPlainObject(invocation.args)) return { ok: false, error: 'args-must-be-object' }
  const provenance = ACTION_PROVENANCES.has(invocation.provenance) ? invocation.provenance : undefined
  if (provenance === undefined) return { ok: false, error: 'invalid-provenance' }
  const runId = asRunId(invocation.runId)
  if (runId === undefined) return { ok: false, error: 'invalid-run-id' }
  const stepId = Number.isInteger(invocation.stepId) && invocation.stepId >= 0 ? invocation.stepId : undefined
  if (stepId === undefined) return { ok: false, error: 'invalid-step-id' }
  const grant = validateGrantShape(invocation.grant)
  if (!grant.ok) return grant
  if (!grant.grant.allowedActions.includes(action)) return { ok: false, error: 'action-not-in-grant' }
  const idempotencyKey = actionIdempotencyKey(runId, stepId, action)
  if (idempotencyKey === null) return { ok: false, error: 'invalid-idempotency-key' }
  return {
    ok: true,
    invocation: {
      action,
      args: invocation.args,
      provenance,
      runId,
      stepId,
      grant: grant.grant,
      idempotencyKey,
    },
  }
}

/** 校验 run_steps 里的一步。 */
function validateRunStep(step, index) {
  if (!isPlainObject(step)) return { ok: false, error: `step-${index}-must-be-object` }
  if (!RUN_STEP_KINDS.has(step.kind)) return { ok: false, error: `step-${index}-invalid-kind` }
  const latency = asNonNegative(step.latencyMs ?? 0)
  if (latency === undefined) return { ok: false, error: `step-${index}-invalid-latency` }
  const summary = (value) => (typeof value === 'string' ? value.slice(0, 1000) : '')
  return {
    ok: true,
    step: {
      stepNo: Number.isInteger(step.stepNo) && step.stepNo >= 0 ? step.stepNo : index,
      kind: step.kind,
      inputSummary: summary(step.inputSummary),
      outputSummary: summary(step.outputSummary),
      latencyMs: latency,
    },
  }
}

/**
 * 校验 RunRecord（ch. 5.3 冻结的 v1 契约）。
 * 返回规范化后的副本：未知字段丢弃、字符串截断、数字夹紧到非负。
 */
export function validateRunRecord(record) {
  if (!isPlainObject(record)) return { ok: false, error: 'run-must-be-object' }
  const runId = asRunId(record.runId)
  if (runId === undefined) return { ok: false, error: 'invalid-run-id' }
  if (!RUN_BACKENDS.has(record.backend)) return { ok: false, error: 'invalid-backend' }
  if (!RUN_STATUSES.has(record.status)) return { ok: false, error: 'invalid-status' }

  const trigger = isPlainObject(record.trigger) ? record.trigger : {}
  if (!RUN_TRIGGER_SOURCES.has(trigger.source)) return { ok: false, error: 'invalid-trigger-source' }

  const usage = isPlainObject(record.usage) ? record.usage : {}
  const normalizedUsage = {}
  for (const key of ['tokensIn', 'tokensOut', 'costEstimate', 'latencyMs']) {
    const value = asNonNegative(usage[key] ?? 0)
    if (value === undefined) return { ok: false, error: `invalid-usage-${key}` }
    normalizedUsage[key] = value
  }

  const rawSteps = Array.isArray(record.steps) ? record.steps : []
  const steps = []
  for (const [index, step] of rawSteps.entries()) {
    const checked = validateRunStep(step, index)
    if (!checked.ok) return checked
    steps.push(checked.step)
  }

  const createdAt = asNonNegative(record.createdAt)
  if (createdAt === undefined) return { ok: false, error: 'invalid-created-at' }
  const finishedAt = record.finishedAt === undefined ? undefined : asNonNegative(record.finishedAt)
  if (record.finishedAt !== undefined && finishedAt === undefined) return { ok: false, error: 'invalid-finished-at' }
  if (finishedAt !== undefined && TERMINAL_RUN_STATUSES.has(record.status) === false) {
    return { ok: false, error: 'finished-at-requires-terminal-status' }
  }

  return {
    ok: true,
    record: {
      runId,
      jobId: asName(record.jobId) ?? '',
      ruleId: asName(record.ruleId) ?? '',
      trigger: {
        source: trigger.source,
        eventId: asName(trigger.eventId) ?? undefined,
      },
      contextSnapshotId: asName(record.contextSnapshotId) ?? undefined,
      backend: record.backend,
      status: record.status,
      steps,
      usage: normalizedUsage,
      error: typeof record.error === 'string' ? record.error.slice(0, 500) : undefined,
      createdAt,
      finishedAt,
    },
  }
}
