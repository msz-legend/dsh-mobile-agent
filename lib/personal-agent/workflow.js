// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 确定性工作流引擎（PRD M4-F8 的"确定性工作流（分支/循环/子任务）"）。
 *
 * 与模型工具循环（agent-runtime 的有界 loop）互补：工作流不经过模型，
 * 每一步都是声明式的确定性行为，适合"查资料→整理→存文件→通知"这类可控编排。
 *
 * 定义形态：
 *   { id, steps: [step, ...] }
 * step 形态（按 type 区分）：
 *   - { id, type: 'action', action, args }        执行一个动作（经注入的 executeStep，
 *       即 ActionExecutor/计划路径，继承授权、审批、C2/C3 与审计，不绕过任何安全边界）
 *   - { id, type: 'branch', cases: [{ when, steps }], else?: steps }
 *       when 是确定性条件对象，取第一个命中的分支内联执行；都不命中走 else
 *   - { id, type: 'loop', times?|while?, maxIterations?, body }
 *       times 固定次数；while 为条件对象（先执行后判断的轮询形态，硬上限兜底）
 *   - { id, type: 'subtask', workflow }            内嵌工作流展开执行（受深度上限约束）
 *
 * 条件对象（确定性求值，绝不做字符串 eval）：
 *   { left, op, right } — left/right 是字面量或 '@' 路径：
 *   '@vars.<stepId>.<path…>' 取步骤结果，'@event.<path…>' 取触发事件。
 *   op ∈ eq | ne | gt | gte | lt | lte | contains | truthy。
 *
 * 预算与停止条件：maxTotalSteps（全工作流步数硬上限）、每层循环 maxIterations、
 * 嵌套深度 maxDepth；超限不是失败而是 status:'stopped' 并给出 reason。
 * 结果：{ ok, status: 'succeeded'|'stopped'|'failed', reason?, executedSteps, vars, error? }。
 * 每个动作步骤的结果写入 vars[step.id]，供后续条件与分支引用。
 */

const WORKFLOW_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/
const CONDITION_OPS = new Set(['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'truthy'])

export const workflowError = (code, message) => Object.assign(new Error(message ?? code), { code })

const validateSteps = (steps, path, depth, errors) => {
  if (!Array.isArray(steps) || steps.length === 0) {
    errors.push(`${path}: steps must be a non-empty array`)
    return
  }
  if (steps.length > 64) {
    errors.push(`${path}: too many steps (max 64 per block)`)
    return
  }
  for (const [index, step] of steps.entries()) {
    const at = `${path}[${index}]`
    if (step === null || typeof step !== 'object' || Array.isArray(step)) {
      errors.push(`${at}: step must be an object`)
      continue
    }
    if (typeof step.id !== 'string' || !STEP_ID_RE.test(step.id)) {
      errors.push(`${at}: invalid step id`)
      continue
    }
    switch (step.type) {
      case 'action': {
        if (typeof step.action !== 'string' || step.action.trim() === '') errors.push(`${at}: action requires a name`)
        if (step.args !== undefined && (step.args === null || typeof step.args !== 'object' || Array.isArray(step.args))) {
          errors.push(`${at}: args must be an object`)
        }
        break
      }
      case 'branch': {
        if (!Array.isArray(step.cases) || step.cases.length === 0 || step.cases.length > 16) {
          errors.push(`${at}: branch requires 1-16 cases`)
          break
        }
        for (const [ci, item] of step.cases.entries()) {
          if (item === null || typeof item !== 'object') errors.push(`${at}.cases[${ci}]: must be an object`)
          else if (item.when === undefined || typeof item.when !== 'object') errors.push(`${at}.cases[${ci}]: requires a when condition`)
          else validateSteps(item.steps, `${at}.cases[${ci}].steps`, depth, errors)
        }
        if (step.else !== undefined) validateSteps(step.else, `${at}.else`, depth, errors)
        break
      }
      case 'loop': {
        if (step.times === undefined && step.while === undefined) errors.push(`${at}: loop requires times or while`)
        if (step.while !== undefined && (typeof step.while !== 'object' || step.while === null)) errors.push(`${at}: while must be a condition object`)
        const times = Number(step.times)
        if (step.times !== undefined && (!Number.isInteger(times) || times < 1 || times > 1000)) errors.push(`${at}: times must be an integer 1-1000`)
        if (step.maxIterations !== undefined && (!Number.isInteger(Number(step.maxIterations)) || Number(step.maxIterations) < 1)) errors.push(`${at}: maxIterations must be a positive integer`)
        validateSteps(step.body, `${at}.body`, depth, errors)
        break
      }
      case 'subtask': {
        if (step.workflow === null || typeof step.workflow !== 'object' || Array.isArray(step.workflow)) {
          errors.push(`${at}: subtask requires a workflow object`)
          break
        }
        if (depth + 1 > 8) {
          errors.push(`${at}: subtask nesting too deep`)
          break
        }
        validateWorkflowInto(step.workflow, `${at}.workflow`, depth + 1, errors)
        break
      }
      default:
        errors.push(`${at}: unknown step type ${String(step.type)}`)
    }
  }
}

export const validateWorkflowInto = (workflow, path, depth, errors) => {
  if (workflow === null || typeof workflow !== 'object' || Array.isArray(workflow)) {
    errors.push(`${path}: workflow must be an object`)
    return
  }
  if (typeof workflow.id !== 'string' || !WORKFLOW_ID_RE.test(workflow.id)) {
    errors.push(`${path}: invalid workflow id`)
  }
  validateSteps(workflow.steps, `${path}.steps`, depth, errors)
}

/** 纯函数校验：返回 { ok, errors }，不抛异常，供规则校验与执行前复检复用。 */
export const validateWorkflow = (workflow) => {
  const errors = []
  validateWorkflowInto(workflow, 'workflow', 0, errors)
  return errors.length === 0 ? { ok: true, errors } : { ok: false, errors }
}

const resolvePath = (root, segments) => {
  let current = root
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined
    current = current[segment]
  }
  return current
}

const resolveValue = (spec, ctx) => {
  if (typeof spec === 'string' && spec.startsWith('@')) {
    const path = spec.slice(1).split('.').filter((part) => part !== '')
    if (path[0] === 'event') return resolvePath(ctx.event ?? {}, path.slice(1))
    if (path[0] === 'vars') return resolvePath(ctx.vars ?? {}, path.slice(1))
    return undefined
  }
  return spec
}

const compare = (left, op, right) => {
  switch (op) {
    case 'eq': return left === right
    case 'ne': return left !== right
    case 'gt': return left > right
    case 'gte': return left >= right
    case 'lt': return left < right
    case 'lte': return left <= right
    case 'contains': return typeof left === 'string' ? left.includes(String(right)) : false
    case 'truthy': return Boolean(left)
    default: return false
  }
}

/** 默认条件求值：纯对象确定性比较，拒绝任何动态求值。 */
export const evaluateCondition = (condition, ctx) => {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) return false
  const op = condition.op ?? 'truthy'
  if (!CONDITION_OPS.has(op)) return false
  const left = resolveValue(condition.left, ctx)
  const right = resolveValue(condition.right, ctx)
  try {
    return compare(left, op, right) === true
  } catch {
    return false
  }
}

/**
 * 创建工作流引擎。executeStep({ action, args, stepId, workflowId, event, rule }) 是唯一副作用出口，
 * 由调用方注入（规则引擎包装模板渲染与执行器）；引擎自身无 I/O。
 */
export function createWorkflowEngine({ executeStep, evaluate = evaluateCondition, maxTotalSteps = 32, maxDepth = 4, maxIterations = 10 } = {}) {
  if (typeof executeStep !== 'function') throw workflowError('invalid-workflow-engine', 'executeStep must be a function')

  const run = async (workflow, { event = null, rule = null, vars = {}, signal = null, depth = 0 } = {}) => {
    let budget = { remaining: maxTotalSteps }
    const results = { ...vars }
    const state = { status: 'succeeded', reason: null, executedSteps: 0, error: null }

    const stop = (reason) => {
      if (state.status === 'succeeded') {
        state.status = 'stopped'
        state.reason = reason
      }
    }
    const fail = (error) => {
      if (state.status !== 'failed') {
        state.status = 'failed'
        state.error = error
      }
    }

    const chargeStep = () => {
      if (state.status !== 'succeeded') return false
      budget.remaining -= 1
      if (budget.remaining < 0) {
        stop('max-total-steps')
        return false
      }
      return true
    }

    const runBlock = async (steps, ctx) => {
      for (const step of steps) {
        if (state.status !== 'succeeded') return
        if (signal?.aborted === true) {
          stop('aborted')
          return
        }
        switch (step.type) {
          case 'action': {
            if (!chargeStep()) return
            state.executedSteps += 1
            try {
              const result = await executeStep({
                action: step.action,
                args: step.args ?? {},
                stepId: step.id,
                workflowId: workflow.id,
                event: ctx.event,
                rule,
                signal,
              })
              results[step.id] = result
            } catch (error) {
              results[step.id] = { ok: false, error: error?.code ?? error?.message ?? String(error) }
              fail(error?.code ?? 'workflow-action-failed')
            }
            break
          }
          case 'branch': {
            if (!chargeStep()) return
            state.executedSteps += 1
            const matched = step.cases.find((item) => evaluate(item.when, ctx) === true)
            const block = matched !== undefined ? matched.steps : step.else
            if (block !== undefined) await runBlock(block, ctx)
            break
          }
          case 'loop': {
            if (!chargeStep()) return
            state.executedSteps += 1
            const cap = Number.isInteger(Number(step.maxIterations)) ? Number(step.maxIterations) : maxIterations
            const times = step.times !== undefined ? Number(step.times) : null
            const total = times !== null ? Math.min(times, cap) : cap
            let iteration = 0
            // while 采用先执行后判断（轮询形态）：条件通常引用步骤结果，
            // 先跑一次才有初值；times 循环语义不变。
            for (; iteration < total; iteration += 1) {
              if (state.status !== 'succeeded') return
              if (step.while !== undefined && iteration > 0 && evaluate(step.while, ctx) !== true) break
              if (!chargeStep()) return
              await runBlock(step.body, ctx)
            }
            // times 超过 cap 截断，或 while 跑满 cap 仍为真：视为停止而不是无限循环。
            if (state.status === 'succeeded') {
              if (step.while === undefined) {
                if (times > cap) stop('loop-max-iterations')
              } else if (iteration >= total && evaluate(step.while, ctx) === true) {
                stop('loop-max-iterations')
              }
            }
            break
          }
          case 'subtask': {
            if (!chargeStep()) return
            state.executedSteps += 1
            if (depth + 1 > maxDepth) {
              stop('max-depth')
              return
            }
            const sub = await run(step.workflow, { event: ctx.event, rule, vars: results, signal, depth: depth + 1 })
            results[step.id] = { status: sub.status, vars: sub.vars }
            if (sub.status === 'failed') fail(sub.error ?? 'subtask-failed')
            else if (sub.status === 'stopped') stop(sub.reason ?? 'subtask-stopped')
            break
          }
          default:
            fail(`unknown-step-type:${String(step.type)}`)
        }
      }
    }

    await runBlock(workflow.steps, { event, vars: results })
    return { ok: state.status !== 'failed', status: state.status, reason: state.reason, executedSteps: state.executedSteps, vars: results, error: state.error }
  }

  return { run }
}
