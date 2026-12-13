// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 公网隧道看门狗：serviceManaged=true 时定期核对 cloudflared 服务与公网入口，
 * 服务被外部停止（事故复盘 2026-12-13 17:27：自愈把隧道停在停止态 6 小时无人
 * 知晓）或公网长时间不通时自动拉起/重启，并把动作推成手机通知。
 *
 * 判定逻辑全部放在纯函数 decideWatchdogAction 里，tick/定时器只做 IO，方便单测。
 */
import { probeUrl } from './cloudflared.js'
import { restartService, serviceState, startStoppedService } from './connection-repair.js'
import { readTunnelFile } from './cloudflare-setup.js'

export const WATCHDOG_INTERVAL_MS = 60_000
/** 服务 running 但公网连续 N 轮探测不通才升级为重启，避免网络瞬抖引发重启风暴。 */
export const UNREACHABLE_STREAK_LIMIT = 3

/**
 * 纯判定：给定上一轮状态与本轮观测，返回本轮动作。
 * @param {object} input { serviceManaged, state('running'|'stopped'|'pending'|'missing'), probeOk, streak }
 * @returns {{action:'skip'|'none'|'hold'|'start'|'restart', streak:number}}
 */
export function decideWatchdogAction({ serviceManaged = false, state = 'pending', probeOk = false, streak = 0 } = {}) {
  if (serviceManaged !== true) return { action: 'skip', streak: 0 }
  if (state === 'stopped' || state === 'missing') return { action: 'start', streak: 0 }
  if (state !== 'running') return { action: 'hold', streak }
  if (probeOk) return { action: 'none', streak: 0 }
  const next = streak + 1
  if (next >= UNREACHABLE_STREAK_LIMIT) return { action: 'restart', streak: 0 }
  return { action: 'hold', streak: next }
}

/**
 * 单轮巡检。deps 全部可注入以便单测；返回本轮结果（同时写回 state 对象供路由展示）。
 */
export async function watchdogTick({ storeDir, config, state, deps = {} }) {
  const readTunnel = deps.readTunnelFile ?? readTunnelFile
  const stateFn = deps.serviceState ?? serviceState
  const probeFn = deps.probe ?? ((url) => probeUrl(url, 5000))
  const startFn = deps.startService ?? startStoppedService
  const restartFn = deps.restartService ?? restartService
  const notify = deps.notify ?? (() => {})
  const log = deps.log ?? (() => {})

  const file = readTunnel(storeDir)
  const serviceManaged = file.serviceManaged === true
  const publicBase = typeof file.publicBase === 'string' ? file.publicBase.trim() : (config?.publicBase ?? '')
  const svc = await stateFn()
  let probeOk = false
  if (svc === 'running' && publicBase !== '') {
    probeOk = await probeFn(publicBase)
  }
  const prevStreak = Number.isInteger(state?.streak) ? state.streak : 0
  const decision = decideWatchdogAction({ serviceManaged, state: svc, probeOk, streak: prevStreak })

  if (state) {
    state.lastTickAt = Date.now()
    state.lastServiceState = svc
    state.lastProbeOk = svc === 'running' ? probeOk : null
    state.streak = decision.streak
    state.lastAction = decision.action
  }
  if (decision.action === 'skip' || decision.action === 'none' || decision.action === 'hold') {
    return { action: decision.action, serviceState: svc, probeOk }
  }

  log(`tunnel-watchdog: action=${decision.action} service=${svc} probeOk=${probeOk} streak=${prevStreak}`)
  let ok = false
  if (decision.action === 'start') {
    ok = await startFn()
  } else {
    ok = await restartFn()
  }
  if (state) state.lastFix = { action: decision.action, ok, at: Date.now() }
  notify({
    kind: 'system',
    title: ok ? '移动桥隧道已自动恢复' : '移动桥隧道自动恢复失败',
    body: ok
      ? `检测到服务 ${svc === 'running' ? '公网长时间不通' : '被停止'}，已自动${decision.action === 'start' ? '启动' : '重启'} cloudflared。`
      : `检测到服务 ${svc} 异常且自动${decision.action === 'start' ? '启动' : '重启'}失败，请在 PC 端检查隧道设置。`,
    notificationId: 2060,
  })
  return { action: decision.action, ok, serviceState: svc, probeOk }
}

/**
 * 启动周期巡检定时器。返回 stop()。timer 可注入（测试用假定时器）。
 */
export function startTunnelWatchdog({ storeDir, config, deps = {}, intervalMs = WATCHDOG_INTERVAL_MS, timerFactory = null } = {}) {
  const state = { lastTickAt: 0, lastServiceState: '', lastProbeOk: null, streak: 0, lastAction: '', lastFix: null }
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
