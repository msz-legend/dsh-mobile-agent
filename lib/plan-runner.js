// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 分级审批编排（架构 spec 任务 6）。
 *
 * PC 侧：把声明式计划按能力 riskLevel 分组——连续 LOW 合并一批弹一次卡，
 * HIGH 独立弹卡；每批拿到 allowed-once 后才经 controlPlane.execute 下发到手机。
 * 审批门仍复用 bridge.requestDeviceApproval（fail-closed），本模块不开新通道。
 * 脚本无法改写 riskLevel：分级来自注入的 riskByCap（手机能力真源的镜像）。
 */
import { validatePlan, groupByRisk, MAX_STEPS_HARD } from './phone-plan-schema.js'
import { rejectPlanC2 } from './plan-c2-gate.js'

export function createPlanRunner({ bridge, controlPlane, riskByCap, log = () => {} }) {
  /**
   * @param sessionId 服务端认定的会话 id（= 宿主 agent id）。由调用方从 exec.agent.id
   *   取得并透传，绝不接受模型自报；用于审批卡归属与手机模式判定。
   */
  async function run({ plan, callId = 'plan', deviceId, sessionId = '', automation = false, fingerprint = null, ruleId = null, trigger = null, grantScope = null, signal = undefined, autoApproved = false }) {
    // maxSteps 用硬上限 64：DSL repeat 展开后的合法计划（max_steps ≤ 64，schema 已校验）
    // 可越过默认 32 步预算；绝对天花板仍由 phone-plan-schema 强制。
    const validated = validatePlan(plan, { riskByCap, maxSteps: MAX_STEPS_HARD })
    if (!validated.ok) {
      return { status: 'error', error: { code: 'invalid_plan', message: validated.error } }
    }
    const c2Error = rejectPlanC2(validated.plan.steps)
    if (c2Error) return { status: 'error', error: c2Error }
    const groups = validated.groups || groupByRisk(validated.plan.steps, riskByCap || {})
    const results = []
    let firstError

    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      const group = groups[groupIndex]
      const risk = group.risk
      const caps = group.caps
      // 运行被中止（超时、停机、取消）后不再发起新的审批或动作。
      if (signal?.aborted) {
        return { status: 'error', error: { code: 'aborted', message: 'plan aborted' }, results }
      }
      // 审批卡描述整批动作与参数（LOW 批可见全部步骤）。
      const description = group.steps
        .map((s, i) => `${i + 1}. ${s.cap} ${JSON.stringify(s.args)}`)
        .join('; ')
      // 自动化 always 规则只跳过这一处弹卡；计划校验、C2 门与中止检查均已执行。
      const approval = autoApproved === true
        ? 'allowed-once'
        : await bridge.requestDeviceApproval({
          toolName: 'phone_control',
          callId: `${callId}-g${groupIndex}`,
          args: { action: 'run_plan', risk, caps, steps: group.steps },
          sentence: `执行${risk === 'HIGH' ? '高风险' : '低风险'}操作组：${caps.join(', ')}`,
          detail: description,
          risk,
          sessionId,
          automation: automation === true,
          fingerprint,
          ruleId,
          trigger,
          grantScope,
          signal,
        })
      // requestDeviceApproval() resolves to a plain outcome string — the SAME contract
      // createPhoneControlTool.invoke uses (index.js: `outcome !== 'allowed-once'`).
      // It is NOT an {ok, outcome} object; a mock returning that shape hid this on unit tests.
      if (approval !== 'allowed-once') {
        const code = approval === 'unavailable' ? 'approval-unavailable'
          : approval === 'rejected' ? 'approval-rejected'
            : approval === 'cancelled' ? 'approval-cancelled'
              : `approval-${String(approval)}`
        return { status: 'error', error: { code, message: `plan group ${groupIndex} not approved` }, results }
      }

      // Real contract: controlPlane.execute(deviceId, instruction) — TWO positional
      // args (see control-plane.js and index.js). The phone Router receives the plan
      // group in instruction.payload and executes it via its own PlanRouter.
      const instruction = {
        instructionId: `${callId}-g${groupIndex}-${Date.now().toString(36)}`,
        sessionId: typeof sessionId === 'string' ? sessionId : (group.sessionId ?? ''),
        deviceId,
        action: 'run_plan',
        payload: {
          planId: callId,
          groupIndex,
          risk,
          steps: group.steps,
          on_failure: validated.plan.on_failure,
        },
        timeoutMs: validated.plan.timeoutMs ?? 15_000,
        issuedAt: Date.now(),
      }
      const res = await controlPlane.execute(deviceId, instruction)
      const embeddedFailure = Array.isArray(res?.data?.results)
        ? res.data.results.find((item) => item?.status === 'error')
        : undefined
      const groupStatus = embeddedFailure || (res?.status ?? 'ok') !== 'ok' ? 'error' : 'ok'
      if (groupStatus === 'error') {
        firstError ||= res?.error ?? (embeddedFailure
          ? { code: embeddedFailure.code, message: embeddedFailure.message }
          : { code: 'step_failed', message: `group ${groupIndex} failed` })
      }
      results.push({ risk, caps, status: groupStatus, data: res?.data, error: res?.error })
      if (groupStatus !== 'ok' && validated.plan.on_failure !== 'continue') {
        return {
          status: 'error',
          error: res?.error ?? { code: 'step_failed', message: `group ${groupIndex} failed` },
          results,
        }
      }
    }
    if (firstError) return { status: 'error', error: firstError, results }
    return { status: 'ok', results }
  }

  return { run }
}
