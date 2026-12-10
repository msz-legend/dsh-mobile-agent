// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * shell-daemon 的 PC 侧看门狗：按需探活（ping）→ 掉线自动恢复（ensureShellDaemon）→ 可选周期轮询。
 *
 * 设计约束：
 *  - 只编排 './shell-daemon.js' 的现有导出，不修改它本身（并行会话正在为其增加 token 支持，
 *    这里多传的 token / timeoutMs 字段对现有实现是安全的，功能落地后自动生效）；
 *  - rpcFn / ensureFn 均可注入，单测全程 fake，不碰真网络；
 *  - 探活失败 → 自动重启 → 复测一次；并发恢复单飞（single-flight），共享同一次流程；
 *  - token 未指定时，在首次触发重启前用 node:crypto 生成一次并固定复用（重启后的守护沿用
 *    同一 token，客户端对重启无感）；外部指定则原样透传；
 *  - startPolling 用 setTimeout 链而不是 setInterval，避免探活重入；
 *  - 除 node:crypto 外零依赖。
 */

import { randomBytes } from 'node:crypto'

import { DaemonError, ensureShellDaemon, rpc } from './shell-daemon.js'

/** 默认轮询周期：0 = 不做后台轮询，只按需探活。 */
const DEFAULT_PROBE_INTERVAL_MS = 0

/** 默认探活 rpc 超时（毫秒）。 */
const DEFAULT_PROBE_TIMEOUT_MS = 3000

/** 默认日志通道：静默丢弃。 */
const noopLogger = () => {}

/** 从 rpc 结果里提取 proto（容错：空值 / 纯数字 / 对象三种形态）。 */
const protoOf = (result) => {
  if (result === null || result === undefined) return null
  if (typeof result === 'number') return Number.isFinite(result) ? result : null
  return typeof result.proto === 'number' ? result.proto : null
}

/** 提取任意抛出值的可读消息。 */
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 创建守护看门狗（PC 侧探活 + 自动恢复）。
 *
 * @param {object} options 创建参数。
 * @param {string} [options.serial] adb 设备序列号，透传 ensureFn。
 * @param {string} [options.adb='adb'] adb 可执行文件，透传 ensureFn。
 * @param {string} [options.androidDir] Android 工程目录，透传 ensureFn。
 * @param {number} [options.port=43110] 守护端口。
 * @param {string} [options.jarPath] 守护 jar 路径，透传 ensureFn。
 * @param {boolean} [options.build=false] 重启时是否先构建 jar，透传 ensureFn。
 * @param {string} [options.token] 守护鉴权 token；省略时首次（重）启前自动生成一次并固定复用。
 * @param {Function} [options.rpcFn=rpc] 单次 JSON-RPC 调用（默认来自 './shell-daemon.js'，测试注入 fake）。
 * @param {Function} [options.ensureFn=ensureShellDaemon] 拉起守护的完整流程（默认来自 './shell-daemon.js'，测试注入 fake）。
 * @param {Function} [options.logger=noopLogger] 日志函数（接收单条字符串）。
 * @param {number} [options.probeIntervalMs=0] 默认轮询周期毫秒；0 = 不做后台轮询，只按需探活。
 * @param {number} [options.probeTimeoutMs=3000] 探活 rpc 的 timeoutMs。
 * @returns {{
 *   readonly token: string | null,
 *   readonly alive: boolean | null,
 *   ensureAlive(): Promise<{alive: boolean, restarted: boolean, proto: number | null, error?: string}>,
 *   startPolling(intervalMs?: number): void,
 *   stopPolling(): void,
 *   stop(): Promise<void>,
 * }} supervisor 对象。
 */
export function createDaemonSupervisor(options = {}) {
  const {
    serial,
    adb = 'adb',
    androidDir,
    port = 43110,
    jarPath,
    build = false,
    token,
    rpcFn = rpc,
    ensureFn = ensureShellDaemon,
    logger = noopLogger,
    probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  } = options

  // pin_token：外部指定则原样沿用；未指定则在首次触发重启前生成一次并固定（跨重启复用）。
  let resolvedToken = typeof token === 'string' ? token : null
  // last_probe：最近一次探活结果；从未探活为 null。
  let lastAlive = null
  // owned_handle：仅记录 supervisor 自己通过 ensureFn 拉起的守护；外部已存活的守护不代管。
  let handle = null
  // single_flight：进行中的 ensureAlive 共享同一个 Promise，避免并发重复 ensure。
  let recovery = null
  // poll_generation：轮询代次；stopPolling 后旧循环自然终止。
  let pollGeneration = 0
  // poll_timer：当前待触发的 setTimeout 句柄（null = 无待触发轮询）。
  let pollTimer = null

/** 一次探活 ping（token 与超时走 rpc 的 options）。 */
  const probe = async () => {
    const result = await rpcFn(port, 'ping', undefined, {
      token: resolvedToken,
      timeoutMs: probeTimeoutMs,
    })
    return protoOf(result)
  }

  /**
   * 按需探活，掉线时自动重启守护。
   *
   * 流程：ping 成功 → 直接返回；失败 →（首次）固定 token → ensureFn 拉起 → 再 ping 一次。
   * 复测失败返回 alive:false 并携带首次错误消息；ensureFn 自身失败则抛 DaemonError('restart')。
   * 并发调用单飞共享同一次流程。
   */
  const ensureAlive = async () => {
    if (recovery) return recovery
    recovery = (async () => {
      try {
        const proto = await probe()
        lastAlive = true
        return { alive: true, restarted: false, proto }
      } catch (error) {
        const firstError = messageOf(error)
        logger('daemon probe failed: ' + firstError + '; restarting')
        if (!resolvedToken) {
          resolvedToken = randomBytes(32).toString('hex')
          logger('watchdog token generated and pinned for future restarts')
        }
        let owned
        try {
          owned = await ensureFn({
            serial,
            adb,
            androidDir,
            port,
            jarPath,
            build,
            token: resolvedToken,
            rpcFn,
            logger,
          })
        } catch (ensureError) {
          lastAlive = false
          throw new DaemonError('restart', 'daemon restart failed: ' + messageOf(ensureError), ensureError)
        }
        handle = owned
        try {
          const proto = await probe()
          lastAlive = true
          return { alive: true, restarted: true, proto, error: firstError }
        } catch (retryError) {
          lastAlive = false
          logger('daemon still unreachable after restart: ' + messageOf(retryError))
          return { alive: false, restarted: true, proto: null, error: firstError }
        }
      } finally {
        recovery = null
      }
    })()
    return recovery
  }

  /**
   * 启动后台轮询：立即探活一次，然后按周期循环（setTimeout 链，不用 setInterval 以避免重入）。
   * 周期 <= 0（或非数字）视为关闭轮询；已在轮询时重复调用为 no-op。
   * 探活失败只记 logger 并更新 alive 状态，不向上抛。
   */
  const startPolling = (intervalMs = probeIntervalMs) => {
    const interval = Number(intervalMs)
    if (!Number.isFinite(interval) || interval <= 0) {
      logger('watchdog polling disabled (interval must be > 0)')
      return
    }
    if (pollTimer !== null) return
    const generation = ++pollGeneration
    const tick = async () => {
      if (generation !== pollGeneration) return
      pollTimer = null
      try {
        await ensureAlive()
      } catch (error) {
        lastAlive = false
        logger('watchdog poll error: ' + messageOf(error))
      }
      if (generation !== pollGeneration) return
      pollTimer = setTimeout(run, interval)
      if (typeof pollTimer.unref === 'function') pollTimer.unref()
    }
    const run = () => {
      void tick()
    }
    run()
  }

  /** 停止后台轮询（幂等）。 */
  const stopPolling = () => {
    pollGeneration += 1
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  /**
   * 停止看门狗：先停轮询并等待进行中的恢复流程收尾；若 supervisor 自己拉起过守护
   * （持有 handle），调 handle.stop() 撤转发并杀进程；外部启动的守护不代管。
   */
  const stop = async () => {
    stopPolling()
    const pending = recovery
    recovery = null
    if (pending) {
      try {
        await pending
      } catch {
        // 恢复流程自身的失败已在 ensureAlive / 轮询里记录，这里只负责收尾。
      }
    }
    const owned = handle
    handle = null
    if (owned && typeof owned.stop === 'function') {
      await owned.stop()
    }
  }

  return {
    get token() {
      return resolvedToken
    },
    get alive() {
      return lastAlive
    },
    ensureAlive,
    startPolling,
    stopPolling,
    stop,
  }
}
