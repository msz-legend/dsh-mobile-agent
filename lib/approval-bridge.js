// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 审批桥接模块：
 *   1. 订阅宿主 `approval/request` waterfall（prepend + global）；
 *   2. 把请求序列化后经 SSE 推给手机（及桌面页）；
 *   3. 接收手机决策，通过「在 handler 里 resolve」回传宿主；
 *   4. 自带超时计时：审批卡倒计时走完默认按「仅本次」自动放行（用户 2026-11-28 决定）；
 *      可通过 approvalTimeoutAutoAllow:false 退回 fail-closed（`unavailable`）；
 *   5. 维护手机在线/离线，并按会话来源决定「fail closed」还是「交还桌面 UI」；
 *   6. 手机恰好在 SSE 重连间隙时，先给 offlineGraceMs 宽限等设备回来再决定，
 *      避免审批卡片落在断线窗口里被误杀；重连后 replayRequests 补发未决卡片。
 *
 * 关键约束（全部来自实际探测，不是猜测）：
 *   - `{ prepend: true }` 把监听器 unshift 到 hooks 数组最前，与插件激活顺序无关；
 *   - `{ global: true }` 跳过 agent scope 过滤（从 root ctx 注册又要收 agent 请求时是必须项）；
 *   - 宿主词表只有 `allowed-once | rejected | cancelled | unavailable`，
 *     非词表返回值会被归一成 `unavailable`，所以「always」也只能返回 `allowed-once`；
 *   - `approval/asked` / `approval/decided` 是 log-only 审计事件，**绝不**用作应答通道。
 *
 * 设备控制（phone_control）红线（docs/design/TECH-DESIGN.md §3.3）：
 *   - C3 高危动作永久禁止（删除/付款/关机/锁屏/恢复出厂等），不进入审批；
 *   - 手机模式开启时，非 C3 动作（读、点、输入、滑动、导航、截图等）自动放行；
 *   - 手机模式关闭时，phone_control 仍逐条推送人工审批，never 走 always 规则短路；
 *   - 审批超时默认自动放行 'allowed-once'（卡片倒计时结束即视为「仅本次」）；
 *     approvalTimeoutAutoAllow:false 可退回 fail-closed；无设备在线（没看到卡片）一律 fail-closed；
 */

import { actionForPhoneTool, isPhoneTool, validatePhoneControlAction } from './phone-control.js'
import { sessionNotificationId } from './phone-notify.js'
import { automationAlwaysTarget } from './personal-agent/automation-grants.js'

const EXECUTE_TOOLS = new Set(['bash', 'pwsh', 'shell', 'terminal', 'run_code', 'subprocess'])
const WRITE_TOOLS = new Set(['write', 'edit', 'delete', 'move', 'apply_patch'])
const NETWORK_TOOLS = new Set(['web_fetch', 'web_search', 'fetch'])

/**
 * 结算账本参数：settle 会立即从 pending 删除条目，但手机上的卡片可能在超时结算
 * 之后才被点击；decide 需要在 TTL 窗口内仍能返回 already-settled（客户端据此撤卡），
 * 而不是退化成 unknown-request。过期后回落 unknown-request，账本不会无限增长。
 */
export const SETTLED_LEDGER_TTL_MS = 5 * 60 * 1000
export const SETTLED_LEDGER_MAX = 256

const riskyPath = (args) => {
  if (args === null || typeof args !== 'object') return false
  for (const key of ['path', 'file_path', 'filePath', 'target', 'destination']) {
    const value = args[key]
    if (typeof value !== 'string') continue
    const text = value.replace(/\\/g, '/')
    if (text.startsWith('/') || /^[A-Za-z]:\//.test(text)) return true
    if (text.split('/').includes('..')) return true
  }
  return false
}

export function riskOf(toolName, args) {
  const name = String(toolName ?? '').toLowerCase()
  // 设备/手机工具固定高风险（审批卡风险标识；手机模式开启时非 C3 自动放行）
  if (isPhoneTool(name)) return 'high'
  if (EXECUTE_TOOLS.has(name) || WRITE_TOOLS.has(name)) return 'high'
  if (name === 'present') return 'normal'
  if (NETWORK_TOOLS.has(name)) return 'normal'
  if (riskyPath(args)) return 'high'
  return 'normal'
}

export function summarize(toolName, args) {
  if (args === null || args === undefined) return ''
  // 手机工具：突出展示 action 与 selector（审批卡关键决策信息）。
  // 新原子工具名不带 action 参数，用受控映射补全摘要，避免只显示工具名。
  if (isPhoneTool(toolName)) {
    const action = actionForPhoneTool(toolName, args)
    const payload = args !== null && typeof args === 'object'
      ? (args.payload !== null && typeof args.payload === 'object' ? args.payload : args)
      : {}
    const selector = payload.selector
    const lines = []
    if (action !== '') lines.push(`action: ${action}`)
    if (selector !== null && typeof selector === 'object') {
      const by = typeof selector.by === 'string' ? selector.by : ''
      const value = typeof selector.value === 'string' ? selector.value : ''
      if (by !== '' || value !== '') lines.push(`selector: ${by}${by !== '' && value !== '' ? ' ' : ''}${value}`)
    }
    if (typeof payload.text === 'string') lines.push(`text: ${payload.text.slice(0, 80)}`)
    if (typeof payload.package === 'string') lines.push(`package: ${payload.package}`)
    if (lines.length > 0) return lines.join('\n')
  }
  if (typeof args === 'string') return args.slice(0, 400)
  if (typeof args !== 'object') return String(args).slice(0, 400)
  const lines = []
  const push = (label, value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    const text = value.trim().replace(/\s*\n\s*/g, ' ⏎ ')
    lines.push(`${label} ${text.length > 220 ? `${text.slice(0, 220)}…` : text}`)
  }
  push('command:', args.command ?? args.cmd)
  push('path:', args.path ?? args.file_path ?? args.filePath ?? args.target)
  push('url:', args.url)
  push('query:', args.query ?? args.pattern)
  push('name:', args.name)
  if (lines.length === 0) {
    try {
      const json = JSON.stringify(args)
      return json.length > 400 ? `${json.slice(0, 400)}…` : json
    } catch {
      return ''
    }
  }
  return lines.join('\n')
}

export function createApprovalBridge({ config, hub, always, args, origins, log, now = Date.now, notifyPhone, cancelPhoneNotification, notifyTimeoutSettled, getTitle, timeoutMsOf, isPhoneModeEnabled, automationGrants }) {
  const pending = new Map()
  let counter = 0

  // 已结算账本（id → { outcome, at }）：decide 未命中 pending 时先查这里，
  // TTL 内返回 already-settled（真机验收 409 撤卡分支），过期返回 unknown-request。
  const settledLedger = new Map()
  const pruneSettledLedger = () => {
    if (settledLedger.size <= SETTLED_LEDGER_MAX) return
    const t = now()
    for (const [id, record] of settledLedger) {
      if (t - record.at > SETTLED_LEDGER_TTL_MS) settledLedger.delete(id)
    }
    // 仍超限：淘汰最旧记录，保证账本上界。
    while (settledLedger.size > SETTLED_LEDGER_MAX) {
      let oldestId
      let oldestAt = Infinity
      for (const [id, record] of settledLedger) {
        if (record.at < oldestAt) {
          oldestAt = record.at
          oldestId = id
        }
      }
      settledLedger.delete(oldestId)
    }
  }

  // 手机模式是**会话级**的：isPhoneModeEnabled(sessionId) 返回该会话是否开启。
  // 无会话 id（老调用方 / 单元测试桩）一律视为关闭 —— 最小权限。
  const phoneModeOn = (sessionId) => typeof isPhoneModeEnabled === 'function' && isPhoneModeEnabled(sessionId) === true

  /**
   * 手机模式开启时的快速通道：
   * - 普通读/点/输入/滑动/导航/截图等非 C3 动作直接放行，不再弹审批卡；
   * - run_plan 已先经 validatePlan 校验每一步，整组直接放行；
   * - C3 高危动作（删除/付款/关机/锁屏等）返回 rejected，绝不进入审批；
   * - 参数不完整或未知动作返回 undefined，继续走普通审批（不扩大放行面）。
   */
  const autoApprovePhoneDecision = (toolName, toolArgs) => {
    if (!isPhoneTool(toolName)) return undefined
    // 原子工具名是受控映射：模型只能通过 phone_control 兼容入口指定 action，
    // 不能靠给 phone_get_state 塞 action 字段扩大放行面。
    const action = actionForPhoneTool(toolName, toolArgs)
    if (action === '') return undefined
    const check = validatePhoneControlAction({ ...(toolArgs !== null && typeof toolArgs === 'object' ? toolArgs : {}), action })
    if (check.ok === true) return 'allowed-once'
    if (check.error === 'high-risk-action-blocked') return 'rejected'
    return undefined
  }

  const newId = () => {
    counter += 1
    return `apr_${counter.toString(36)}_${now().toString(36)}`
  }

  const settle = (entry, outcome) => {
    if (entry.done === true) return false
    entry.done = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    try {
      entry.offAbort?.()
    } catch {
      /* ignore */
    }
    entry.offAbort = undefined
    pending.delete(entry.id)
    settledLedger.set(entry.id, { outcome, at: now() })
    pruneSettledLedger()
    entry.resolve(outcome)
    hub.broadcast({ type: 'approval-resolved', requestId: entry.id, outcome })
    return true
  }

  /**
   * C5：审批超时结算通知（放行与拒绝都推）。正文由 index.js 注入的可靠通知通道
   * （notifyPhoneReliable 模式）拼装，含工具名与「已超时自动放行/已超时自动拒绝」双语。
   * fire-and-forget：通知失败绝不影响结算结果。
   */
  const notifyTimeoutOutcome = (entry, outcome) => {
    if (typeof notifyTimeoutSettled !== 'function') return
    try {
      notifyTimeoutSettled({
        toolName: entry.toolName,
        sessionId: entry.sessionId,
        outcome, // 'allowed-once' | 'rejected'
        notificationId: 2101,
      })
    } catch (error) {
      log('approval timeout notify failed:', error?.message ?? error)
    }
  }

  /** 交还桌面：把请求重新委托给后续 answerer（dsh-api-remotes 会转发给桌面 owner 页面）。 */
  const delegate = (entry) => {
    Promise.resolve()
      .then(() => entry.next())
      .then(
        (value) => settle(entry, value),
        (error) => {
          log('delegation failed:', error?.message ?? error)
          settle(entry, 'unavailable')
        },
      )
  }

  /** decide 409 的双语可行动文案（C4 契约：客户端直接展示 friendly 字段）。 */
  const DECIDE_ERRORS = {
    'already-settled': {
      zh: '该审批已被处理（可能已超时自动放行/拒绝）',
      en: 'This approval was already handled (it may have been auto-allowed or auto-rejected after timeout)',
    },
    'unknown-request': {
      zh: '该审批请求不存在或已过期，请回到最新审批列表',
      en: 'This approval request no longer exists or has expired; open the latest approval list',
    },
    'bad-decision': {
      zh: '决策值无效（仅支持 once / reject / always）',
      en: 'Invalid decision (only once / reject / always are supported)',
    },
    'always-fingerprint-unavailable': {
      zh: '无法识别该工具的参数指纹，不能记住为「始终允许」；请改用「仅本次」或「拒绝」',
      en: 'The arguments of this tool cannot be fingerprinted, so it cannot be remembered as "always"; use "once" or "reject" instead',
    },
  }

  /** 手机决策入口（decide 409 携带 friendly 双语文案）。 */
  const decide = ({ requestId, decision, deviceId }) => {
    const entry = pending.get(String(requestId ?? ''))
    if (entry === undefined) {
      // 已结算且在账本 TTL 内 → already-settled（客户端撤卡）；过期 → unknown-request。
      const id = String(requestId ?? '')
      const record = settledLedger.get(id)
      if (record !== undefined) {
        if (now() - record.at <= SETTLED_LEDGER_TTL_MS) {
          return { ok: false, error: 'already-settled', friendly: DECIDE_ERRORS['already-settled'] }
        }
        settledLedger.delete(id)
      }
      return { ok: false, error: 'unknown-request', friendly: DECIDE_ERRORS['unknown-request'] }
    }
    if (entry.done === true) {
      return { ok: false, error: 'already-settled', friendly: DECIDE_ERRORS['already-settled'] }
    }
    if (decision === 'once') {
      settle(entry, 'allowed-once')
      log(`approval ${entry.id} allowed-once by ${deviceId ?? 'desktop'}`)
      return { ok: true, outcome: 'allowed-once' }
    }
    if (decision === 'reject') {
      settle(entry, 'rejected')
      log(`approval ${entry.id} rejected by ${deviceId ?? 'desktop'}`)
      return { ok: true, outcome: 'rejected' }
    }
    if (decision === 'always') {
      // 自动化审批卡：只按绑定 ruleId + 参数指纹的有界规则记忆，不写交互式 always 表。
      if (entry.request?.automation === true) {
        const target = automationAlwaysTarget({ ...entry.request, args: entry.args })
        if (target.ok !== true) {
          return { ok: false, error: target.error, friendly: DECIDE_ERRORS['always-fingerprint-unavailable'] }
        }
        const saved = automationGrants?.add?.(target)
        if (saved?.ok !== true) {
          return { ok: false, error: saved?.error ?? 'always-grant-unavailable' }
        }
        settle(entry, 'allowed-once')
        log(`approval ${entry.id} allowed-once + remembered automation rule ${target.ruleId}/${target.action}`)
        return { ok: true, outcome: 'allowed-once', rule: saved.rule }
      }
      // 设备控制永不记住 always 规则：自动放行只由手机模式开关决定。
      if (isPhoneTool(entry.toolName)) {
        return { ok: false, error: 'always-not-allowed-for-phone-control' }
      }
      const rule = always.add({
        sessionId: entry.sessionId,
        toolName: entry.toolName,
        args: entry.args,
        scope: config.alwaysScope,
      })
      // C-5a：指纹不可识别时 always.add 拒绝落库；此时绝不悄悄降级成 allowed-once
      // （那等于没记住却放行了一个用户以为会持续被记住的操作），卡片保留待 once/reject。
      if (rule === undefined) {
        return {
          ok: false,
          error: 'always-fingerprint-unavailable',
          friendly: DECIDE_ERRORS['always-fingerprint-unavailable'],
        }
      }
      // 对宿主仍然只能返回唯一合法授权值
      settle(entry, 'allowed-once')
      log(`approval ${entry.id} allowed-once + remembered ${rule.label}`)
      return { ok: true, outcome: 'allowed-once', rule }
    }
    return { ok: false, error: 'bad-decision', friendly: DECIDE_ERRORS['bad-decision'] }
  }

  /** 解析会话名称：getTitle(sessionId) 由 index.js 注入（宿主 ctx.sessionTitle），失败静默返回 undefined。 */
  const resolveTitle = (id) => {
    if (typeof getTitle !== 'function') return undefined
    try {
      const value = getTitle(id)
      return typeof value === 'string' && value !== '' ? value : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 推卡到设备并开始倒计时。runApproval（真实审批）与 probeRequest（验收探针）
   * 共用这一份实现 —— 卡片广播、手机通知、动态超时（手机模式 15s）、超时结算通知
   * 与真实审批完全同一条代码路径。
   *
   * @param {object} flowContext - { sessionId, name, call, origin, sessionTitle, phoneControl,
   *   toolArgs, next, signal, reason, displayReason }
   * @param {(outcome: string) => void} resolve
   * @returns {object|undefined} pending entry（signal 已中止时返回 undefined）
   */
  const startDeviceFlow = (flowContext, resolve) => {
    const { sessionId, name, call, origin, sessionTitle, phoneControl, toolArgs, next, signal, reason, displayReason, automation, fingerprint, ruleId, trigger, grantScope } = flowContext
    const id = newId()
    const baseTimeoutMs = origin === 'remote' ? config.approvalTimeoutRemoteMs : config.approvalTimeoutMs
    // 动态超时覆盖：由调用方（index.js 的手机模式）按当前会话状态缩短倒计时；
    // 缺省回落到配置值，保证既有行为不变。
    const dynamic = typeof timeoutMsOf === 'function' ? Number(timeoutMsOf({ origin, toolName: name, baseTimeoutMs, sessionId })) : NaN
    const timeoutMs = Number.isFinite(dynamic) && dynamic > 0 ? Math.floor(dynamic) : baseTimeoutMs
    // 一次取时：issuedAt 与 expiresAt 必须来自同一个时刻，否则 now() 在两次调用之间
    // 走过 1ms 就会让「倒计时长度」比 timeoutMs 少 1ms（手机上表现为倒计时跳秒）。
    const issuedAt = now()
    const expiresAt = issuedAt + timeoutMs
    // always 的记忆粒度是「工具名 + 参数指纹」。参数不可识别时不再退化成
    // 「仅工具名」授权（C-5a：那会放大授权面）——卡片标注不可记住，decide 端拒绝落库。
    const recognized = always.fingerprint(name, toolArgs)
    const pattern = recognized === undefined
      ? { key: `tool:${name}`, label: `${name}（参数不可识别，不能记住为 always）` }
      : { key: recognized.key, label: recognized.label }

    if (signal !== undefined && signal.aborted === true) {
      resolve('cancelled')
      return undefined
    }

    const entry = {
      id,
      sessionId,
      toolName: name,
      callId: call,
      args: toolArgs,
      origin,
      resolve,
      next,
      done: false,
      timer: undefined,
      offAbort: undefined,
    }

    // C1 契约：高危判定复用现有 riskOf（执行/写入/手机控制级高危集合）。
    // 高危审批超时自动拒绝（fail-closed），非高危维持「仅本次自动放行」。
    // timeoutOutcome 随审批卡（SSE feed / 重连回放）与 decide 相关响应下发，
    // 手机端据此区分两种倒计时结局文案（Web 端 Slice A 消费该字段）。
    const risk = riskOf(name, toolArgs)
    // 自动化触发（规则/调度，无人在场）一律 fail-closed：超时即拒绝，
    // 不受全局 approvalTimeoutAutoAllow 与风险等级影响（PRD M7-F4）。
    const timeoutOutcome = automation === true || risk === 'high' ? 'reject' : 'allow'

    entry.timer = setTimeout(() => {
      // 用户决定（2026-11-28）：审批卡倒计时走完自动按「仅本次」放行，不再 fail-closed。
      // 仅作用于「已经把卡片推到手机、用户看到了倒计时但没点」的这条 timer 路径；
      // 无设备在线的 finishWithoutDevice 仍保持 fail-closed（那条路用户根本没看到卡片）。
      // 2026-12（C-1）：高危工具例外——超时改按 rejected 结算（fail-closed），
      // 避免无人值守时高危操作静默通过；非高危维持 allowed-once。
      if (timeoutOutcome === 'reject') {
        log(`approval ${id} timed out after ${timeoutMs}ms -> rejected (high risk, fail closed)`)
        settle(entry, 'rejected')
        notifyTimeoutOutcome(entry, 'rejected')
        return
      }
      if (config.approvalTimeoutAutoAllow !== false) {
        log(`approval ${id} timed out after ${timeoutMs}ms -> allowed-once (auto-allow on card timeout)`)
        settle(entry, 'allowed-once')
        notifyTimeoutOutcome(entry, 'allowed-once')
      } else {
        log(`approval ${id} timed out after ${timeoutMs}ms -> unavailable (fail closed)`)
        settle(entry, 'unavailable')
      }
    }, timeoutMs)

    if (signal !== undefined && typeof signal.addEventListener === 'function') {
      const onAbort = () => {
        log(`approval ${id} cancelled by host signal`)
        settle(entry, 'cancelled')
      }
      signal.addEventListener('abort', onAbort, { once: true })
      entry.offAbort = () => signal.removeEventListener('abort', onAbort)
    }

    const request = {
      requestId: id,
      sessionId,
      sessionTitle,
      toolName: name,
      callId: call,
      reason,
      displayReason,
      summary: summarize(name, toolArgs),
      risk,
      timeoutOutcome,
      argsKnown: toolArgs !== undefined,
      argsRecognized: recognized !== undefined,
      pattern,
      // 设备控制强制逐次人工审批：前端据此隐藏「始终允许」按钮与「将记住…」文案，
      // 避免展示一个点了必然 409、还会让审批挂起到超时的无效按钮（后端 decide 仍独立拒绝 always）。
      // C-5a：指纹不可识别的调用同样隐藏 always（decide 端 fail-closed 拒绝落库）。
      noAlways: phoneControl === true || recognized === undefined,
      origin,
      automation: automation === true,
      fingerprint: typeof fingerprint === 'string' ? fingerprint : null,
      ruleId: typeof ruleId === 'string' ? ruleId : null,
      trigger: typeof trigger === 'string' ? trigger : null,
      grantScope: typeof grantScope === 'string' && grantScope !== '' ? grantScope : null,
      timeoutMs,
      expiresAt,
      issuedAt,
    }
    entry.request = request
    pending.set(id, entry)
    hub.broadcast({ type: 'approval', request })
    // 配对的 App 直连通知：点通知即可在手机上处理审批。fire-and-forget，不阻塞审批流。
    if (typeof notifyPhone === 'function') {
      try {
        notifyPhone({
          id,
          toolName: name,
          sessionId: sessionId === '' ? undefined : sessionId,
          sessionTitle,
          timeoutMs,
          timeoutOutcome,
          ruleId: typeof ruleId === 'string' ? ruleId : undefined,
          trigger: typeof trigger === 'string' ? trigger : undefined,
          grantScope: typeof grantScope === 'string' && grantScope !== '' ? grantScope : undefined,
          automation: automation === true,
          risk,
          reason: typeof reason === 'string' ? reason : undefined,
        })
      } catch (error) {
        log('approval phone notify failed:', error?.message ?? error)
      }
    }
    return entry
  }

  /**
   * 设备审批的共享实现：构造请求上下文 → always 判定 → 推卡 → 等待决策。
   * `approval/request` waterfall（普通工具）与 requestDeviceApproval（phone_control）
   * 共用这一份逻辑，绝不维护两套 pending / 超时 / 离线处理。
   *
   * @param {object} context - { agent, toolName, callId, toolArgs, next, signal, reason, displayReason }
   */
  const runApproval = ({ agent, toolName, callId, toolArgs, next, signal, reason, displayReason, automation = false, fingerprint = null, ruleId = null, trigger = null, grantScope = null }) => {
    const sessionId = agent === undefined ? '' : String(agent)
    const name = String(toolName ?? '')
    const call = callId === undefined ? '' : String(callId)
    const origin = origins.originOf(sessionId)
    const sessionTitle = resolveTitle(sessionId)
    const phoneControl = isPhoneTool(name)

    // 手机模式开启：非 C3 动作直接放行，不再为读/点/输入弹卡。
    // C3 已在 createPhoneControlTool.invoke 入口硬拒绝；这里再做一次防御性判断，
    // 确保任何调用路径都不会把高危动作送进审批或执行。
    if (phoneControl && phoneModeOn(sessionId) && automation !== true) {
      const auto = autoApprovePhoneDecision(name, toolArgs)
      if (auto !== undefined) {
        log(`phone approval ${auto} automatically (phone mode on, tool=${name}, action=${actionForPhoneTool(name, toolArgs)})`)
        return auto
      }
    }

    // 设备控制红线：在 always.match 之前判断，phone_control 永不走规则短路。
    // 手机模式关闭时每条指令仍推送到人工审批卡（once/reject），无设备时 fail-closed。
    // 手机模式开启时只有 autoApprovePhoneDecision 放行的非 C3 动作会提前返回；
    // 参数异常/未知动作仍走审批，C3 已在上面直接 rejected。
    // 1) always 规则命中：不再打扰任何人，但对宿主仍返回唯一合法授权值。
    const remembered = phoneControl ? undefined : always.match(sessionId, name, toolArgs)
    if (remembered !== undefined) {
      log(`approval short-circuited by rule "${remembered.label}" (${name})`)
      return 'allowed-once'
    }

    // 3) 推给设备并等待（2 的宽限到期后若设备回来了也走这里）。
    const context = { sessionId, name, call, origin, sessionTitle, phoneControl, toolArgs, next, signal, reason, displayReason, automation, fingerprint, ruleId, trigger, grantScope }

    /** 宽限到期仍无设备：远程 fail closed，本地交还桌面；phone_control 一律 fail closed。 */
    const finishWithoutDevice = (resolve) => {
      if (origin === 'remote' || phoneControl) {
        log(`approval for ${phoneControl ? 'phone_control' : 'remote session ' + sessionId} failed closed (no paired device online)`)
        resolve('unavailable')
        return
      }
      Promise.resolve()
        .then(() => next())
        .then(resolve, (error) => {
          log('delegation failed:', error?.message ?? error)
          resolve('unavailable')
        })
    }

    // 2) 没有在线设备：先给一个宽限期等手机重连（SSE 断线重连通常在数秒内完成），
    //    避免审批恰好落在重连间隙就被 fail closed / 误交桌面。宽限为 0 时维持旧行为。
    if (!hub.hasOnlineDevice()) {
      const graceMs = config.offlineGraceMs ?? 0
      if (graceMs > 0) {
        log(`no device online; grace ${graceMs}ms for a device to reconnect`)
        return new Promise((resolve) => {
          let finished = false
          let timer
          let offOnline = () => {}
          let offAbort = () => {}
          const finish = (fn) => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            try {
              offOnline()
            } catch {
              /* ignore */
            }
            try {
              offAbort()
            } catch {
              /* ignore */
            }
            fn()
          }
          // 注意不能 unref：事件循环只剩这个计时器时 Node 会直接退出，
          // 宽限（默认 5s）就永远等不到触发。与上方审批超时计时器行为保持一致。
          timer = setTimeout(() => finish(() => finishWithoutDevice(resolve)), graceMs)
          offOnline = hub.onceDeviceOnline(() =>
            finish(() => {
              log(`device reconnected within grace; pushing approval for ${sessionId || 'unknown session'}`)
              startDeviceFlow(context, resolve)
            }),
          )
          if (signal !== undefined && typeof signal.addEventListener === 'function') {
            const onAbort = () => finish(() => resolve('cancelled'))
            signal.addEventListener('abort', onAbort, { once: true })
            offAbort = () => signal.removeEventListener('abort', onAbort)
            if (signal.aborted === true) {
              finish(() => resolve('cancelled'))
            }
          }
        })
      }
      // 宽限禁用：维持旧的「立即决定」同步语义
      if (origin === 'remote' || phoneControl) {
        log(`approval for ${phoneControl ? 'phone_control' : 'remote session ' + sessionId} failed closed (no paired device online)`)
        return 'unavailable'
      }
      return next()
    }

    return new Promise((resolve) => startDeviceFlow(context, resolve))
  }

  /** waterfall 监听器本体：从宿主请求里取参数，交给共享的设备审批流。 */
  const handler = (req, next) => {
    const callId = req?.callId === undefined ? '' : String(req.callId)
    return runApproval({
      agent: req?.agent?.id,
      toolName: req?.toolName,
      callId,
      toolArgs: args.take(callId)?.args,
      next,
      signal: req?.signal,
      reason: req?.reason,
      displayReason: req?.displayReason,
    })
  }

  /**
   * 直接对设备发起一次人工审批（phone_control 专用入口）。
   *
   * 宿主没有公开工具注册 API，phone_control 的调用不会经过 approval/request waterfall；
   * 为避免审批逻辑空转，工具入口必须调用这个方法。它与 handler 共用 runApproval：
   * 同样的推送/决策/pending/超时/离线宽限/掉线 fail-closed/always 红线。
   * next 恒为 fail-closed 的 'unavailable'，任何情况下都不会静默放行。
   *
   * @param {object} request - { toolName?, callId?, args, sessionId?, signal?, reason?, displayReason? }
   * @returns {Promise<'allowed-once'|'rejected'|'cancelled'|'unavailable'>}
   */
  const requestDeviceApproval = (request) => {
    const input = request !== null && typeof request === 'object' ? request : {}
    const toolName = input.toolName === undefined ? 'phone_control' : String(input.toolName)
    const failClosedNext = async () => 'unavailable'
    return Promise.resolve(runApproval({
      agent: input.sessionId,
      toolName,
      callId: input.callId,
      toolArgs: input.args,
      next: failClosedNext,
      signal: input.signal,
      reason: input.reason,
      displayReason: input.displayReason,
      automation: input.automation === true,
      fingerprint: typeof input.fingerprint === 'string' ? input.fingerprint : null,
      ruleId: typeof input.ruleId === 'string' ? input.ruleId : null,
      trigger: typeof input.trigger === 'string' ? input.trigger : null,
      grantScope: typeof input.grantScope === 'string' ? input.grantScope : null,
    }))
  }

  /**
   * 验收探针创建的 requestId → 创建时间。/approval-probe 的 settle/purge 只允许操作
   * 探针自己创建的审批，绝不触碰真实工具审批（即使调用面被隧道误判穿透，
   * 攻击者也只能干扰探针请求本身，无法替用户批准/拒绝任何真实待审批）。
   * 结算成功后条目保留到 TTL 过期（与 settledLedger 同周期）——手机卡片上再点一次
   * 应得到 already-settled「已被处理」，而不是退化成 not-a-probe 的陌生错误。
   */
  const probeIds = new Map()

  /**
   * 验收探针：可控地制造一条真实的待审批请求（POST /approval-probe，仅 loopback）。
   * 完全复用 startDeviceFlow——卡片广播、手机通知、动态超时（手机模式 15s）、
   * 高危超时结算与真实审批是同一条代码路径，验收结论因此可以直接外推到真实流程。
   * 工具名使用真实名字：pwsh → riskOf 判 high（超时 reject），web_fetch → normal（超时 allow）。
   *
   * @param {object} input - { sessionId?, toolName?, args? }
   * @returns {object} 与审批卡同构的请求摘要（requestId/risk/timeoutOutcome/timeoutMs/expiresAt…）
   */
  const probeRequest = (input = {}) => {
    const data = input !== null && typeof input === 'object' ? input : {}
    const toolName = typeof data.toolName === 'string' && data.toolName !== '' ? data.toolName : 'pwsh'
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : ''
    const toolArgs = data.args !== undefined && data.args !== null ? data.args : { command: 'echo dmb-acceptance-probe' }
    const context = {
      sessionId,
      name: toolName,
      call: `probe_${now().toString(36)}_${counter}`,
      origin: origins.originOf(sessionId),
      sessionTitle: resolveTitle(sessionId),
      phoneControl: isPhoneTool(toolName),
      toolArgs,
      next: async () => 'unavailable',
      signal: undefined,
      reason: '验收探针：手动创建的可控审批（POST /approval-probe）',
      displayReason: 'acceptance-probe',
    }
    let entry
    new Promise((resolve) => { entry = startDeviceFlow(context, resolve) })
    if (entry === undefined) throw new Error('probe-start-failed')
    for (const [id, at] of probeIds) {
      if (now() - at > SETTLED_LEDGER_TTL_MS) probeIds.delete(id)
    }
    probeIds.set(entry.id, now())
    const request = entry.request ?? {}
    return {
      requestId: entry.id,
      sessionId,
      toolName,
      risk: request.risk,
      timeoutOutcome: request.timeoutOutcome,
      timeoutMs: request.timeoutMs,
      issuedAt: request.issuedAt,
      expiresAt: request.expiresAt,
      noAlways: request.noAlways,
    }
  }

  /**
   * 验收探针：静默撤下一条待审批——不广播 approval-resolved、不写结算账本。
   * 撤下后 decide 返回 409 unknown-request，用来验收手机端「已过期请求点按撤卡」路径。
   *
   * @param {string} requestId
   * @returns {{ ok: boolean, error?: string, requestId?: string }}
   */
  const probePurge = (requestId) => {
    const id = String(requestId ?? '')
    const entry = pending.get(id)
    if (entry === undefined) {
      return { ok: false, error: settledLedger.has(id) ? 'already-settled' : 'unknown-request' }
    }
    entry.done = true
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    try {
      entry.offAbort?.()
    } catch { /* ignore */ }
    entry.offAbort = undefined
    pending.delete(id)
    probeIds.delete(id)
    entry.resolve('unavailable')
    // 撤下手机上还挂着的审批卡片：与创建时同一 kind/sessionId 槽位推导，手机端幂等取消。
    // 桌面侧已 resolve('unavailable')，卡片继续挂着只会让用户点到一个 409 unknown-request。
    // notificationId 必须与 notifyApproval 的 show 帧同源（sessionId ?? requestId 的
    // sessionNotificationId 散列）：手机端 notificationId 优先于 2500..2504 分槽，
    // 撤卡帧缺了它就会按错槽取消、ONGOING 卡片永远撤不掉（真机验收 P1 缺口）。
    if (typeof cancelPhoneNotification === 'function') {
      try {
        const sid = entry.request?.sessionId
        cancelPhoneNotification({
          kind: 'approval',
          sessionId: sid === '' || sid === undefined ? undefined : String(sid),
          notificationId: sessionNotificationId(sid ?? id),
        })
      } catch (error) {
        log('approval phone cancel failed:', error?.message ?? error)
      }
    }
    log(`approval probe ${id} purged silently (no broadcast, no ledger)`)
    return { ok: true, requestId: id }
  }

  /**
   * 探针专用结算：只接受 probeRequest 创建的 requestId；其余一律拒绝。
   * 真实审批的结算必须走 /decision（设备配对或宿主桌面），探针路由无权触碰。
   */
  const decideProbe = (input = {}) => {
    const id = String(input.requestId ?? '')
    const at = probeIds.get(id)
    if (at === undefined || now() - at > SETTLED_LEDGER_TTL_MS) {
      // 探针创建但已结算/过期的，交给 decide 的账本给出 already-settled
      if (!settledLedger.has(id)) {
        return { ok: false, error: 'not-a-probe', friendly: { zh: '该请求不是验收探针创建的审批', en: 'This request was not created by the acceptance probe' } }
      }
    }
    return decide({ requestId: id, decision: input.decision ?? 'once', deviceId: 'probe' })
  }

  /** 手机全部离线时的兜底：远程会话/设备控制 fail closed，本地会话交还桌面。 */
  hub.onOffline(() => {
    for (const entry of [...pending.values()]) {
      if (entry.origin === 'remote' || isPhoneTool(entry.toolName)) {
        log(`approval ${entry.id} failed closed: last device went offline (${isPhoneTool(entry.toolName) ? 'phone_control' : 'remote'})`)
        settle(entry, 'unavailable')
      } else {
        log(`approval ${entry.id} handed back to desktop: last device went offline`)
        delegate(entry)
      }
    }
  })

  return {
    handler,
    decide,
    requestDeviceApproval,
    probeRequest,
    probePurge,
    decideProbe,
    isProbe: (id) => {
      const at = probeIds.get(String(id ?? ''))
      return at !== undefined && now() - at <= SETTLED_LEDGER_TTL_MS
    },
    settledLedgerSize: () => settledLedger.size,
    /**
     * SSE 重连回放：把所有未决审批原样补发给刚连上的客户端。
     * 卡片按 requestId 幂等，客户端已渲染过的会去重，不会出现双卡。
     */
    replayRequests: (send) => {
      for (const entry of [...pending.values()]) {
        if (entry.done === true || entry.request === undefined) continue
        send({ type: 'approval', request: entry.request })
      }
    },
    pending: () => [...pending.values()].map((entry) => ({
      requestId: entry.id,
      sessionId: entry.sessionId,
      toolName: entry.toolName,
      origin: entry.origin,
      risk: entry.request?.risk ?? null,
      ruleId: entry.request?.ruleId ?? null,
      trigger: entry.request?.trigger ?? null,
      expiresAt: entry.request?.expiresAt ?? null,
      automation: entry.request?.automation === true,
      noAlways: entry.request?.noAlways === true,
    })),
    pendingCount: () => pending.size,
  }
}
