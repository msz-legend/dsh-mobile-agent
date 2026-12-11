// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 虚拟屏（shadow display）PC 侧客户端 + 设备状态跟踪器。
 *
 * 职责边界：纯函数 + 注入依赖。本模块**不**管 adb / forward / 生命周期，
 * 那部分是 `lib/shell-daemon.js` 的 `ensureShellDaemon()` 与 `lib/daemon-watchdog.js`；
 * 这里只把「守护的 9 个固定动词」包成 JS 方法，并把「交还（handoff）」当成正常业务分支处理。
 *
 * ── 为什么三个 flag 走请求 params（而不是别的方式）────────────────────────
 * 守护进程是 `app_process` 拉起的独立 JVM（shell uid，见
 * android/app/src/main/java/com/dsh/mobilebridge/shelldaemon/ShadowDaemonApp.kt），
 * 它拿不到主 App 的无障碍窗口态：没有 ActivityManager 前台包名回调、看不到 keyguard、
 * 也不知道当前窗口是否带 FLAG_SECURE。spec.md AC4.7 给出的推荐接线路径就是
 * 「上层知道状态 → 随每次请求带可选布尔 `secure`/`locked`/`foregroundSensitive` →
 * 守护与构造注入的 provider 取 OR」，守护因此保持纯 JVM、不跨进程取状态。
 * 所以本客户端在**敏感动词**（tap/swipe/type/press_key）上无条件把三个布尔显式写进 params：
 * 显式带 false 也比「缺省」好——缺省时守护要退回 provider，而 provider 恒为 false。
 * 安全动词（display_list/screenshot/ui_tree/status/handoff_to_main）不加，
 * 因为它们不注入、守护侧也不走 guardSensitive（AC4.4 只在敏感动词前判）。
 *
 * ── 为什么 flag 由事件流推导（而不是同步查询）──────────────────────────
 * 手机端 WS 事件（`{type:"event", event:"screen_state"|"foreground_app", payload}`）是 PC 侧
 * 唯一持续、低成本的设备态来源（control-plane 已在线收流）。推导规则刻意保守：
 *   - `locked`：App 显式上报 `locked===true`，或 `isInteractive===false`，或 `state` 是
 *     `off`/`dozing`。后两条是**近似**——屏幕灭/非交互时必然无法在虚拟屏上看到结果，
 *     真机解锁前一切注入都应交还用户，所以宁可多交还不误注入。
 *   - `secure`：App 显式上报 `secure===true`，或 `locked===true`（锁屏即视为安全态）。
 *   - `foregroundSensitive`：前台包名命中 C2 名单（`lib/blocklist-guard.js` isBlockedPackage）。
 *   - 初值全 false：**无事件 = 不阻断**，对齐守护侧 provider 缺省 false 与 AC4.5
 *     「默认策略下对既有调用零 false positive」的要求。
 * keyguard 布尔本身无法从 DisplayManager 的 on/off 推出（息屏 ≠ 一定上了锁），
 * 所以主 App 上报 `locked` 后经 `lib/personal-agent/event-envelope.js` 的
 * `screen_state` SAFE_FIELDS 透传到这里；envelope 是 fail-closed 的，未知字段一律丢弃。
 *
 * ── -32007 / -32008 的返回语义 ────────────────────────────────────────
 * 守护命中交还时**不产生任何注入**（AC4.4：判定在参数校验与建屏之前），只回错误信封。
 * 本客户端把它 resolve 成 `{ ok:false, handoff:true, ... }` 而不是 reject：
 * 交还是产品期望的行为分支，调用方要的是「该由用户在主屏做」这个事实，不是异常。
 * -32008（需确认）同理 resolve `{ ok:false, confirmRequired:true, ... }`。
 * 其它错误（-32601/-32602/连接失败/超时）原样 reject——那些是真故障。
 */

import { DEFAULT_DAEMON_PORT, rpc } from './shell-daemon.js'
import { isBlockedPackage } from './blocklist-guard.js'

/** 守护固定动词名册（spec S4 revision `dsh-shadow-1`）。 */
export const SHADOW_VERBS = Object.freeze([
  'display_list',
  'tap',
  'swipe',
  'type',
  'press_key',
  'screenshot',
  'ui_tree',
  'handoff_to_main',
  'status',
])

/** 注入前会被 guardSensitive 拦截的动词（AC4.4）。 */
export const SENSITIVE_SHADOW_VERBS = Object.freeze(['tap', 'swipe', 'type', 'press_key'])

/** 交还硬阻断（守护 RpcErrors.HANDOFF_REQUIRED）。 */
export const CODE_HANDOFF_REQUIRED = -32007
/** 需上层确认（守护 RpcErrors.CONFIRM_REQUIRED）。 */
export const CODE_CONFIRM_REQUIRED = -32008
/** 守护 foregroundHint 缺省值；data.hint 缺失时客户端补同一个值。 */
export const DEFAULT_FOREGROUND_HINT = 'activate_main_activity'

const SCREEN_STATES = new Set(['on', 'off', 'dozing', 'unknown'])

/** 只接受真布尔；其它（缺省/字符串/数字/null）返回 undefined，表示「没上报」。 */
const asBool = (value) => (typeof value === 'boolean' ? value : undefined)

/**
 * 从设备事件流推导 `{ secure, locked, foregroundSensitive }`。
 *
 * @param {object} [options]
 * @param {(packageName?: string) => boolean} [options.isSensitivePackage] C2 判定，默认 isBlockedPackage
 * @param {() => number} [options.now] 观测时间戳来源（便于测试/调试）
 */
export function createShadowStateTracker({ isSensitivePackage = isBlockedPackage, now = Date.now } = {}) {
  if (typeof isSensitivePackage !== 'function') {
    throw new TypeError('isSensitivePackage must be a function')
  }

  // 原始观测值（snapshot 直接暴露，便于真机排查「为什么被判成锁屏」）。
  const observed = {
    state: 'unknown',
    payloadLocked: undefined,
    payloadSecure: undefined,
    isInteractive: undefined,
    packageName: undefined,
    foregroundSensitive: false,
    lastScreenAt: undefined,
    lastForegroundAt: undefined,
    screenEvents: 0,
    foregroundEvents: 0,
    ignoredEvents: 0,
  }

  const payloadOf = (rawOrEnvelope) => {
    if (rawOrEnvelope === null || typeof rawOrEnvelope !== 'object') return null
    const payload =
      rawOrEnvelope.payload !== null && typeof rawOrEnvelope.payload === 'object'
        ? rawOrEnvelope.payload
        : {}
    return { event: typeof rawOrEnvelope.event === 'string' ? rawOrEnvelope.event.trim() : '', payload }
  }

  /**
   * 摄入一条 `{event, payload}`：control-plane 的原始帧与 normalizeDeviceEvent 的输出同形态，
   * 都能直接喂进来。未知事件忽略；非法字段忽略（保持上一次观测，不猜）。
   */
  const ingest = (rawOrEnvelope) => {
    const parsed = payloadOf(rawOrEnvelope)
    if (parsed === null) return false
    const { event, payload } = parsed
    if (event === 'screen_state') {
      const state = typeof payload.state === 'string' ? payload.state : undefined
      if (state !== undefined && SCREEN_STATES.has(state)) observed.state = state
      const locked = asBool(payload.locked)
      if (locked !== undefined) observed.payloadLocked = locked
      const secure = asBool(payload.secure)
      if (secure !== undefined) observed.payloadSecure = secure
      const interactive = asBool(payload.isInteractive)
      if (interactive !== undefined) observed.isInteractive = interactive
      observed.lastScreenAt = now()
      observed.screenEvents += 1
      return true
    }
    if (event === 'foreground_app') {
      const pkg = typeof payload.packageName === 'string' ? payload.packageName.trim() : ''
      if (pkg !== '') {
        observed.packageName = pkg
        // 只有 === true 才算敏感：把「判定函数返回非布尔」当 false，避免误拦。
        observed.foregroundSensitive = isSensitivePackage(pkg) === true
      }
      observed.lastForegroundAt = now()
      observed.foregroundEvents += 1
      return true
    }
    observed.ignoredEvents += 1
    return false
  }

  /**
   * 交还 flag（三个布尔恒在，显式传送给守护）。
   * 观测值是「粘性」的：字段缺省不清除上一次观测——宁可多交还，也不要把
   * 已知的锁屏状态因为一条不完整的事件就忘掉。回到未锁需要显式 `locked:false` + 亮屏。
   */
  const flags = () => {
    const locked =
      observed.payloadLocked === true ||
      observed.isInteractive === false ||
      observed.state === 'off' ||
      observed.state === 'dozing'
    const secure = observed.payloadSecure === true || locked === true
    return {
      secure,
      locked,
      foregroundSensitive: observed.foregroundSensitive === true,
    }
  }

  const snapshot = () => ({ ...observed })

  const reset = () => {
    observed.state = 'unknown'
    observed.payloadLocked = undefined
    observed.payloadSecure = undefined
    observed.isInteractive = undefined
    observed.packageName = undefined
    observed.foregroundSensitive = false
    observed.lastScreenAt = undefined
    observed.lastForegroundAt = undefined
    observed.screenEvents = 0
    observed.foregroundEvents = 0
    observed.ignoredEvents = 0
  }

  return { ingest, flags, snapshot, reset }
}

/**
 * 守护动词的 JS 门面。
 *
 * @param {object} options
 * @param {{ flags: () => {secure:boolean, locked:boolean, foregroundSensitive:boolean} }} options.tracker
 *   状态来源（通常 createShadowStateTracker()，或任何鸭子类型的替身）。
 * @param {(port:number, method:string, params:object, options:object) => Promise<any>} [options.rpc]
 *   单次 JSON-RPC 调用，默认 shell-daemon.js 的 rpc（测试可注入 fake）。
 * @param {number} [options.port=43110]
 * @param {string} [options.token] HMAC 握手 token（透传给 rpc 的 options）。
 * @param {string} [options.host] 转发后的宿主地址（透传）。
 * @param {number} [options.timeoutMs] 单次调用超时（透传）。
 * @param {(info:{verb:string, data:object, flags:object}) => any} [options.onHandoff]
 *   命中 -32007 时的交还动作；抛错不会污染返回值（错误文本挂在 `handoffError` 上）。
 */
export function createShadowClient({
  tracker,
  rpc: rpcFn = rpc,
  port = DEFAULT_DAEMON_PORT,
  token,
  host,
  timeoutMs,
  onHandoff = async () => {},
} = {}) {
  if (tracker === null || typeof tracker !== 'object' || typeof tracker.flags !== 'function') {
    throw new TypeError('createShadowClient requires a tracker object with a flags() function')
  }
  if (typeof rpcFn !== 'function') throw new TypeError('rpc must be a function')

  const baseOptions = {}
  if (token !== undefined) baseOptions.token = token
  if (host !== undefined) baseOptions.host = host
  if (timeoutMs !== undefined) baseOptions.timeoutMs = timeoutMs

  /** 发一个动词：敏感动词显式带三个 flag；-32007/-32008 resolve 成业务分支对象。 */
  const call = async (verb, params, { withFlags = false } = {}) => {
    const requestParams = params === null || typeof params !== 'object' ? {} : { ...params }
    if (withFlags) Object.assign(requestParams, tracker.flags())
    let result
    try {
      result = await rpcFn(port, verb, requestParams, { ...baseOptions })
    } catch (error) {
      const code = error?.detail?.code
      const data = error?.detail?.data ?? {}
      if (code === CODE_HANDOFF_REQUIRED) {
        const flags = tracker.flags()
        let handoffError
        try {
          await onHandoff({ verb, data, flags })
        } catch (thrown) {
          handoffError = String(thrown?.message ?? thrown)
        }
        return {
          ok: false,
          handoff: true,
          code: CODE_HANDOFF_REQUIRED,
          verb,
          data,
          foregroundHint:
            typeof data?.hint === 'string' && data.hint !== '' ? data.hint : DEFAULT_FOREGROUND_HINT,
          ...(handoffError === undefined ? {} : { handoffError }),
        }
      }
      if (code === CODE_CONFIRM_REQUIRED) {
        return { ok: false, confirmRequired: true, code: CODE_CONFIRM_REQUIRED, verb, data }
      }
      throw error
    }
    return result
  }

  const sensitive = (verb) => (params) => call(verb, params, { withFlags: true })
  const safe = (verb) => (params) => call(verb, params)

  return {
    // 只读 / 不注入
    displayList: safe('display_list'),
    screenshot: safe('screenshot'),
    uiTree: safe('ui_tree'),
    status: safe('status'),
    // 敏感动词（会走守护 guardSensitive）
    tap: sensitive('tap'),
    swipe: sensitive('swipe'),
    type: sensitive('type'),
    pressKey: sensitive('press_key'),
    /** 主动交还：AC4.3 语义，只通知，不加 flag（自身不注入）。 */
    handoffToMain: (reason) =>
      call('handoff_to_main', typeof reason === 'string' && reason !== '' ? { reason } : {}),
    /** 逃生舱：直接按守护动词名调用（verb 必须在名册内）。 */
    call: (verb, params) => {
      if (!SHADOW_VERBS.includes(verb)) {
        throw new TypeError('unknown shadow verb: ' + String(verb))
      }
      return call(verb, params, { withFlags: SENSITIVE_SHADOW_VERBS.includes(verb) })
    },
    flags: () => tracker.flags(),
  }
}
