// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 公网隧道看门狗：serviceManaged=true 时定期核对 cloudflared 服务与公网入口，
 * 服务被外部停止（事故复盘 2026-12-13 17:27：自愈把隧道停在停止态 6 小时无人
 * 知晓）或公网长时间不通时自动拉起/重启，并把动作推成手机通知。
 *
 * 判定逻辑全部放在纯函数 decideWatchdogAction 里，tick/定时器只做 IO，方便单测。
 */
import { probeUrlDetailed } from './cloudflared.js'
import { restartService, serviceState, startStoppedService } from './connection-repair.js'
import { readTunnelFile } from './cloudflare-setup.js'

export const WATCHDOG_INTERVAL_MS = 60_000
/** 服务 running 但公网连续 N 轮探测不通才升级为重启，避免网络瞬抖引发重启风暴。 */
export const UNREACHABLE_STREAK_LIMIT = 3
/** 修复动作（start/restart）失败后的退避窗口：期间只探测不再尝试修复，避免通知风暴。 */
export const RESTART_BACKOFF_MS = 30 * 60_000

/** 网络层失败域：本机→Cloudflare 边缘链路问题，重启 cloudflared 无济于事。 */
const NETWORK_DOMAINS = new Set(['dns', 'connect', 'timeout'])

/**
 * 纯判定：给定上一轮状态与本轮观测，返回本轮动作。
 * @param {object} input { serviceManaged, state('running'|'stopped'|'pending'|'missing'),
 *   probeOk, probeDomain('http'|'http5xx'|'dns'|'connect'|'timeout'|undefined), streak }
 * @returns {{action:'skip'|'none'|'hold'|'wait'|'start'|'restart', streak:number, domain?:string}}
 */
export function decideWatchdogAction({ serviceManaged = false, state = 'pending', probeOk = false, probeDomain, streak = 0 } = {}) {
  if (serviceManaged !== true) return { action: 'skip', streak: 0 }
  if (state === 'stopped' || state === 'missing') return { action: 'start', streak: 0 }
  if (state !== 'running') return { action: 'hold', streak }
  if (probeOk) return { action: 'none', streak: 0 }
  // 2026-12-30 复盘：夜里 PC→CF 边缘链路抖动（dns/connect/timeout）被当成隧道死亡，
  // 触发 3 轮重启 + 假「已恢复」通知。网络层失败时重启无意义 → 静默等待链路自愈；
  // 只有边缘可达但隧道死（http5xx/530）或无法判定（旧布尔探测）才走 streak 升级。
  if (probeDomain !== undefined && NETWORK_DOMAINS.has(probeDomain)) {
    return { action: 'wait', streak: 0, domain: probeDomain }
  }
  const next = streak + 1
  if (next >= UNREACHABLE_STREAK_LIMIT) return { action: 'restart', streak: 0 }
  return { action: 'hold', streak: next }
}

/**
 * 单轮巡检。deps 全部可注入以便单测；返回本轮结果（同时写回 state 对象供路由展示）。
 * probe 可返回布尔（旧契约）或 probeUrlDetailed 的 {ok, domain} 细分结果。
 */
export async function watchdogTick({ storeDir, config, state, deps = {} }) {
  const readTunnel = deps.readTunnelFile ?? readTunnelFile
  const stateFn = deps.serviceState ?? serviceState
  const probeFn = deps.probe ?? ((url) => probeUrlDetailed(url, 5000))
  const startFn = deps.startService ?? startStoppedService
  const restartFn = deps.restartService ?? restartService
  const log = deps.log ?? (() => {})

  const file = readTunnel(storeDir)
  const serviceManaged = file.serviceManaged === true
  const publicBase = typeof file.publicBase === 'string' ? file.publicBase.trim() : (config?.publicBase ?? '')
  const svc = await stateFn()
  let probeOk = false
  let probeDomain
  if (svc === 'running' && publicBase !== '') {
    const probed = await probeFn(publicBase)
    if (typeof probed === 'object' && probed !== null) {
      probeOk = probed.ok === true
      probeDomain = typeof probed.domain === 'string' ? probed.domain : undefined
    } else {
      probeOk = probed === true
    }
  }
  const prevStreak = Number.isInteger(state?.streak) ? state.streak : 0
  const decision = decideWatchdogAction({ serviceManaged, state: svc, probeOk, probeDomain, streak: prevStreak })

  if (state) {
    const prevAction = state.lastAction
    state.lastTickAt = Date.now()
    state.lastServiceState = svc
    state.lastProbeOk = svc === 'running' ? probeOk : null
    state.lastProbeDomain = probeDomain
    state.streak = decision.streak
    state.lastAction = decision.action
    if (decision.action === 'wait' && prevAction !== 'wait') {
      log(`tunnel-watchdog: probe ${decision.domain} failure (local network link), waiting silently`)
    }
  }
  if (probeOk && state) state.restartBackoffUntil = 0
  if (decision.action === 'skip' || decision.action === 'none' || decision.action === 'hold' || decision.action === 'wait') {
    return { action: decision.action, serviceState: svc, probeOk, domain: decision.domain }
  }

  // 退避期内不再尝试修复：上一轮 start/restart 刚失败（最常见是 DSH 非管理员、
  // sc 权限被拒），重复尝试只会每轮推送失败通知。探测恢复时退避已被清除。
  if (Date.now() < Number(state?.restartBackoffUntil ?? 0)) {
    if (state) state.lastAction = 'backoff'
    return { action: 'backoff', serviceState: svc, probeOk }
  }

  log(`tunnel-watchdog: action=${decision.action} service=${svc} probeOk=${probeOk} streak=${prevStreak}`)
  let ok = false
  if (decision.action === 'start') {
    ok = await startFn()
  } else {
    ok = await restartFn()
  }
  if (state) state.lastFix = { action: decision.action, ok, at: Date.now() }
  if (!ok && state) {
    state.restartBackoffUntil = Date.now() + RESTART_BACKOFF_MS
    log(`tunnel-watchdog: ${decision.action} failed, backing off ${Math.round(RESTART_BACKOFF_MS / 60000)}min`)
  } else if (state) {
    state.restartBackoffUntil = 0
  }
  // 2026-12-30 用户决策：重连全程静默——修复动作只留 bridge.log，不再推 2060 通知。
  return { action: decision.action, ok, serviceState: svc, probeOk }
}

/**
 * 启动周期巡检定时器。返回 stop()。timer 可注入（测试用假定时器）。
 */
export function startTunnelWatchdog({ storeDir, config, deps = {}, intervalMs = WATCHDOG_INTERVAL_MS, timerFactory = null } = {}) {
  const state = { lastTickAt: 0, lastServiceState: '', lastProbeOk: null, streak: 0, lastAction: '', lastFix: null, restartBackoffUntil: 0 }
  const log = deps.log ?? (() => {})
  let ticking = false
  const tick = async () => {
    if (ticking) return // 上一轮还没结束（重启环最长约 3.5 分钟），跳过本轮不排队
    ticking = true
    try {
      await watchdogTick({ storeDir, config, state, deps })
    } catch (error) {
      log(`tunnel-watchdog: tick failed: ${String(error?.message ?? error)}`)
    } finally {
      ticking = false
    }
  }
  if (timerFactory) {
    return { state, stop: () => timerFactory.stop(), tickOnce: tick }
  }
  const timer = setInterval(() => { void tick() }, intervalMs)
  if (typeof timer?.unref === 'function') timer.unref()
  return { state, stop: () => clearInterval(timer), tickOnce: tick }
}
