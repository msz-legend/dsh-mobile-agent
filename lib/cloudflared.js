// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * cloudflared 隧道管理器：公网档通道。
 *
 * 两种模式：
 *   quick  零账号临时隧道 `cloudflared tunnel --url http://127.0.0.1:<edgePort>`，
 *          从进程输出解析 https://<random>.trycloudflare.com 作为 publicBase；
 *   token  远程管理的命名隧道 `cloudflared tunnel run --token <token>`，
 *          域名在 Cloudflare 后台配置，publicBase 需要用户显式提供。
 *
 * 设计约束：
 *   - spawn 不经 shell，参数全部走数组，token 不写日志；
 *   - 意外退出按指数退避自动重启（封顶 30s，稳定 5 分钟后计数清零）；
 *   - stop() 幂等，插件卸载（scoped.effect 清理）时必须干净收尾。
 */
import { execFile, spawn } from 'node:child_process'
import http from 'node:http'
import https from 'node:https'

const QUICK_URL = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/gi
/** cloudflared 自身的服务端点也会以 *.trycloudflare.com 出现在日志里，不是隧道地址。 */
const NON_TUNNEL_HOSTS = /^(?:api|www|update)\.trycloudflare\.com$/i
const RESTART_CAP_MS = 30_000
const STABLE_MS = 5 * 60_000
const KILL_GRACE_MS = 2_000
const STDERR_TAIL_CHARS = 2000
/** QUIC 连败 N 次后降级 http2。 */
const QUIC_FALLBACK_LIMIT = 3

/**
 * QUIC(udp/7844) 被掐断时的典型输出特征：WARP 接管流量、运营商 UDP 管制、
 * 防火墙封 udp 都命中这些模式；tcp 层报错（http2 模式）不会命中。
 */
const QUIC_FAIL_PATTERN =
  /quic|control stream error|context deadline exceeded|no recent network activity|dial udp|failed to create .*connection/i

/** 判断一段 cloudflared 输出是否是 QUIC 类失败（http2 降级决策用）。 */
export function isQuicFailureText(text) {
  return typeof text === 'string' && QUIC_FAIL_PATTERN.test(text)
}

/**
 * QUIC 连续失败后的协议降级决策。
 * @returns {'http2'|undefined} undefined = 不降级（已是 http2 或失败次数未达阈值）
 */
export function nextProtocol({ configProtocol, protocolOverride, quicFailures, fallbackAfter = QUIC_FALLBACK_LIMIT }) {
  const effective = protocolOverride ?? (typeof configProtocol === 'string' ? configProtocol : '')
  if (effective === 'http2') return undefined
  if (quicFailures < fallbackAfter) return undefined
  return 'http2'
}

/** 从 cloudflared 的输出里提取 quick tunnel 地址（跳过 api/www/update 等服务端点）。 */
export function parseTunnelUrl(text) {
  if (typeof text !== 'string') return undefined
  for (const match of text.matchAll(QUICK_URL)) {
    const url = match[0]
    if (!NON_TUNNEL_HOSTS.test(url.slice(8))) return url
  }
  return undefined
}

/**
 * C-3：quick 隧道换新地址的系统通知事件（kind:'system'，走 phone-notify 可靠通道）。
 * 纯函数：只拼事件形状，不发。
 */
export function tunnelUrlChangedEvent({ previousUrl, url }) {
  return {
    kind: 'system',
    title: '隧道地址已更新',
    body: `新的访问地址：${url}。旧地址 ${previousUrl} 已失效，请使用新地址重新连接。/ New tunnel address: ${url}. The previous address ${previousUrl} is no longer valid.`,
  }
}

/** C-7：隧道意外退出即将重启的通知事件。 */
export function tunnelRestartEvent({ code, signal, delayMs }) {
  return {
    kind: 'system',
    title: '公网隧道异常退出，正在自动重启',
    body: `cloudflared 已退出（code=${code ?? 'null'} signal=${signal ?? 'null'}），${Math.round(delayMs / 1000)} 秒后自动重启。/ The cloudflared tunnel exited and will restart in ${Math.round(delayMs / 1000)}s.`,
  }
}

/** C-7：QUIC 连败降级 http2 的通知事件。 */
export function tunnelProtocolFallbackEvent() {
  return {
    kind: 'system',
    title: '隧道协议已从 QUIC 降级为 http2',
    body: 'QUIC(udp/7844) 连续失败（可能是 WARP 接管流量或运营商 UDP 管制），本次运行改用 http2(tcp/443)。/ QUIC kept failing; switched to http2 (tcp/443) for this run.',
  }
}

/** C-7：健康探测恢复的通知事件。 */
export function tunnelRecoveredEvent({ url }) {
  return {
    kind: 'system',
    title: '公网隧道已恢复',
    body: `隧道重新可达${typeof url === 'string' && url !== '' ? `：${url}` : ''}。/ The tunnel is reachable again${typeof url === 'string' && url !== '' ? `: ${url}` : ''}.`,
  }
}

/**
 * C-5b：构造 cloudflared 的 spawn 参数与附加环境。
 * token 模式：token 经 TUNNEL_TOKEN env 注入（cloudflared `tunnel run` 支持），
 * 不进 argv —— 避免出现在进程列表、崩溃转储或他处日志里。
 * @returns {{args: string[], env: Record<string,string>}} env 仅含需附加的变量，调用方与 process.env 合并。
 */
export function tunnelSpawnPlan({ tunnelMode, tunnelToken, tunnelProtocol, protocolOverride, targetPort }) {
  const protocol = protocolOverride ?? (typeof tunnelProtocol === 'string' && tunnelProtocol !== '' ? tunnelProtocol : '')
  const protocolArgs = protocol !== '' ? ['--protocol', protocol] : []
  if (tunnelMode === 'token') {
    return { args: ['tunnel', '--no-autoupdate', ...protocolArgs, 'run'], env: { TUNNEL_TOKEN: String(tunnelToken ?? '') } }
  }
  return { args: ['tunnel', '--no-autoupdate', ...protocolArgs, '--url', `http://127.0.0.1:${targetPort}`], env: {} }
}

/**
 * 探测一个公网地址并区分失败域（2026-12-30 复盘：夜里 PC→CF 边缘链路抖动时，
 * 看门狗把「本机网络不通」误判成「隧道死了」，反复重启 cloudflared 并推假通知）。
 * @returns {{ok:boolean, domain:'http'|'http5xx'|'dns'|'connect'|'timeout'}}
 *  - ok:true            domain 'http'     拿到任意 <500 响应（含 401/403）→ 入口活着
 *  - ok:false domain 'http5xx'           5xx/530 → 边缘可达但隧道/源站死了 → 重启有意义
 *  - ok:false domain 'dns'|'connect'|'timeout'  本机→边缘网络层失败 → 重启无济于事，静默等待
 */
export function probeUrlDetailed(url, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (ok, domain) => {
      if (settled) return
      settled = true
      resolve({ ok, domain })
    }
    try {
      const lib = url.startsWith('https:') ? https : http
      const req = lib.request(
        url,
        { method: 'GET', timeout: timeoutMs, headers: { 'user-agent': 'dsh-mobile-bridge-health' } },
        (res) => {
          res.resume()
          if (Number(res.statusCode) >= 500) finish(false, 'http5xx')
          else finish(true, 'http')
        },
      )
      req.on('timeout', () => {
        try {
          req.destroy()
        } catch {
          /* ignore */
        }
        finish(false, 'timeout')
      })
      req.on('error', (error) => {
        const code = String(error?.code ?? '').toUpperCase()
        if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') finish(false, 'dns')
        else finish(false, 'connect')
      })
      req.end()
    } catch {
      finish(false, 'connect')
    }
  })
}

/**
 * 布尔版探测（兼容既有调用方）：任意 HTTP <500 响应（含 401/403）都算「通」；
 * 网络错误或 5xx/530 才算不健康。失败域细分用 probeUrlDetailed。
 */
export function probeUrl(url, timeoutMs = 8000) {
  return probeUrlDetailed(url, timeoutMs).then((r) => r.ok)
}

export function createCloudflared({
  config,
  targetPort,
  log,
  onUrl,
  healthUrl,
  healthIntervalMs = 60_000,
  healthFailLimit = 3,
  probe = probeUrl,
  // C-3/C-7：隧道自愈与地址变更通知回调（index.js 注入 phone-notify 的 system 通道）。
  notify,
}) {
  const bin = config.tunnelBin || 'cloudflared'
  let child = undefined
  let stopping = false
  // P0-6：start() 里 await detectBinary()（最长 8s，Windows 杀软扫描会更久）期间 stop() 把
  // stopping 置 true，start 恢复执行后无条件 stopping=false + spawn → 孤儿隧道带退避重启。
  // 代际计数：stop()/start() 各自递增 generation；start 在 await 之后校验自己的代次是否仍最新，
  // 过期则放弃启动，不再覆盖 stopping。
  let generation = 0
  let currentUrl = undefined
  let found = false
  let startedAt = 0
  let lastError = undefined
  let restarts = 0
  let restartTimer = undefined
  let killTimer = undefined
  let healthTimer = undefined
  let healthFails = 0
  let quicFailures = 0
  // undefined = 跟随 config；'http2' = QUIC 连败后降级（本次 start 会话内 sticky）。
  let protocolOverride
  // C-3：跨重启保留的最近一次对外 quick 地址（进程退出会清 currentUrl，但用户手里
  // 还拿着旧地址，必须能判断「这次解析出来的是不是新地址」）。
  let lastUrl = undefined
  // C-7：健康降级标记——阈值重启后置 true，下一次探测成功时推「已恢复」并复位。
  let healthDegraded = false
  // C-7：同事件 60s 去重（重启风暴时不轰炸手机）。
  const notifiedAt = Object.create(null)
  const NOTIFY_DEDUPE_MS = 60_000

  /** C-7：带 60s 去重的通知（fire-and-forget，失败绝不影响隧道逻辑）。 */
  const notifyDeduped = (key, payload) => {
    const now = Date.now()
    if ((notifiedAt[key] ?? -Infinity) + NOTIFY_DEDUPE_MS > now) return
    notifiedAt[key] = now
    try {
      notify?.(payload)
    } catch {
      /* 通知失败不影响隧道 */
    }
  }

  const status = () => ({
    enabled: config.tunnelEnabled === true,
    mode: config.tunnelMode,
    running: child !== undefined,
    url: currentUrl,
    binary: bin,
    pid: child?.pid,
    startedAt: startedAt > 0 ? startedAt : undefined,
    lastError,
    restarts,
    protocol: protocolOverride ?? (typeof config.tunnelProtocol === 'string' && config.tunnelProtocol !== '' ? config.tunnelProtocol : undefined),
    quicFailures,
    // C-11a：二进制缺失时的本地化可行动安装指引（设置页直接展示）。
    binaryMissing: binaryMissing === true ? true : undefined,
    installHint: binaryMissing === true
      ? {
          zh: `未检测到 cloudflared（${bin}）。请安装：winget install Cloudflare.cloudflared，或从 https://github.com/cloudflare/cloudflared/releases 下载后把 tunnelBin 指向可执行文件`,
          en: `cloudflared not found (${bin}). Install via "winget install Cloudflare.cloudflared", or download it from https://github.com/cloudflare/cloudflared/releases and point tunnelBin at the executable`,
        }
      : undefined,
  })

  const stopHealth = () => {
    if (healthTimer !== undefined) {
      clearInterval(healthTimer)
      healthTimer = undefined
    }
    healthFails = 0
  }
  const currentHealthUrl = () => (typeof healthUrl === 'function' ? healthUrl() : healthUrl)
  // 周期探测「隧道是否真的通」：连续失败达到阈值就杀掉子进程，交给 exit 的退避重启逻辑拉起来。
  const startHealth = () => {
    stopHealth()
    const first = currentHealthUrl()
    if (typeof first !== 'string' || first === '') return
    healthTimer = setInterval(() => {
      if (stopping || child === undefined) return
      const target = currentHealthUrl()
      if (typeof target !== 'string' || target === '') return
      void probe(target, 8000)
        .then((ok) => {
          if (stopping) return
          if (ok === true) {
            // C-7：从降级状态恢复 → 推一条「已恢复」（60s 去重）。
            if (healthDegraded === true) {
              healthDegraded = false
              notifyDeduped('tunnel-recovered', tunnelRecoveredEvent({ url: target }))
            }
            healthFails = 0
            return
          }
          healthFails += 1
          lastError = `health check failed (${healthFails}/${healthFailLimit}): ${target}`
          log(lastError)
          if (healthFails >= healthFailLimit && child !== undefined) {
            healthFails = 0
            healthDegraded = true
            log('health check threshold reached; restarting cloudflared')
            try {
              child.kill()
            } catch {
              /* ignore */
            }
          }
        })
        .catch(() => undefined)
    }, healthIntervalMs)
    if (typeof healthTimer.unref === 'function') healthTimer.unref()
  }
  const clearTimers = () => {
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer)
      restartTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
    stopHealth()
  }

  const spawnTunnel = () => {
    found = false
    // 协议：quick 隧道默认走 QUIC(udp/7844)；装了 Cloudflare WARP 这类接管流量的
    // 客户端、或运营商 UDP 管制时，QUIC 会反复失败（control stream error /
    // no recent network activity），隧道频繁重连、地址不断变化，手机端表现为 HTTP 530。
    // 连败 QUIC_FALLBACK_LIMIT 次后自动降级 --protocol http2(tcp/443) 并 sticky。
    const fallback = nextProtocol({ configProtocol: config.tunnelProtocol, protocolOverride, quicFailures })
    if (fallback !== undefined) {
      protocolOverride = fallback
      quicFailures = 0
      log(`QUIC 连续失败 ${QUIC_FALLBACK_LIMIT} 次，降级 --protocol http2 重启（本次运行内不再切回 QUIC）`)
      // C-7：协议降级推一条 system 通知（60s 去重）。
      notifyDeduped('protocol-fallback', tunnelProtocolFallbackEvent())
    }
    // C-5b：token 不走 argv（会出现在进程列表/崩溃日志里），改用 TUNNEL_TOKEN env 注入
    // （cloudflared `tunnel run` 支持 TUNNEL_TOKEN 环境变量）。日志也不打印 token。
    const plan = tunnelSpawnPlan({
      tunnelMode: config.tunnelMode,
      tunnelToken: config.tunnelToken,
      tunnelProtocol: config.tunnelProtocol,
      protocolOverride,
      targetPort,
    })
    const args = plan.args
    let proc
    try {
      proc = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...plan.env } })
    } catch (error) {
      lastError = error?.message ?? String(error)
      log('cloudflared spawn failed:', lastError)
      return
    }
    child = proc
    startedAt = Date.now()
    log(`cloudflared started (pid ${proc.pid}, mode ${config.tunnelMode})`)
    startHealth()

    let tail = ''
    const consume = (chunk) => {
      const text = chunk.toString('utf8')
      // 始终保留 stderr 尾巴：进程意外退出时带进日志，否则失败原因无从排查。
      tail = `${tail}${text}`.slice(-STDERR_TAIL_CHARS)
      if (found || config.tunnelMode !== 'quick') return
      const url = parseTunnelUrl(tail)
      if (url === undefined) return
      found = true
      currentUrl = url
      log(`quick tunnel ready: ${url}`)
      // C-3：地址变更不再静默——老地址失效时日志明示，并经可靠通知通道推新地址
      // （channelsChanged 广播由 index.js 的 onUrl 已有机制负责）。
      if (lastUrl !== undefined && lastUrl !== url) {
        log(`quick tunnel address changed: ${lastUrl} -> ${url}（旧地址已失效，请使用新地址）`)
        try {
          notify?.(tunnelUrlChangedEvent({ previousUrl: lastUrl, url }))
        } catch {
          /* 通知失败不影响隧道 */
        }
      }
      lastUrl = url
      try {
        onUrl?.(url)
      } catch {
        /* 回调失败不影响隧道 */
      }
      startHealth()
    }
    proc.stdout?.on('data', consume)
    proc.stderr?.on('data', consume)

    proc.on('error', (error) => {
      lastError = error?.message ?? String(error)
      log('cloudflared process error:', lastError)
    })

    proc.on('exit', (code, signal) => {
      child = undefined
      currentUrl = undefined
      stopHealth()
      if (stopping) return
      const stable = Date.now() - startedAt > STABLE_MS
      if (stable) {
        restarts = 0
        // 稳定跑过 5 分钟说明当前协议可用，QUIC 失败计数重新起算。
        quicFailures = 0
      }
      // 记录 QUIC 类失败，供下次 spawnTunnel 做降级决策。
      if (isQuicFailureText(tail)) {
        quicFailures += 1
        log(`cloudflared QUIC-like failure ${quicFailures}/${QUIC_FALLBACK_LIMIT}`)
      }
      const delay = Math.min(RESTART_CAP_MS, 1000 * 2 ** Math.min(restarts, 5))
      restarts += 1
      lastError = `exited unexpectedly (code=${code ?? 'null'} signal=${signal ?? 'null'}); tail: ${tail.slice(-STDERR_TAIL_CHARS).replace(/\s+/g, ' ').trim()}`
      log(`cloudflared ${lastError}; restarting in ${delay}ms`)
      // C-7：自愈不再静默——推一条「正在重启」system 通知（60s 去重防重启风暴轰炸）。
      notifyDeduped('tunnel-restart', tunnelRestartEvent({ code, signal, delayMs: delay }))
      restartTimer = setTimeout(() => {
        restartTimer = undefined
        if (!stopping) spawnTunnel()
      }, delay)
      if (typeof restartTimer.unref === 'function') restartTimer.unref()
    })
  }

  // C-11a：二进制探测失败的本地化标记，status() 据此给出安装指引。
  let binaryMissing = false

  const detectBinary = (timeoutMs = 8000) =>
    new Promise((resolve) => {
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        binaryMissing = !ok
        resolve(ok)
      }
      try {
        execFile(bin, ['--version'], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
          if (error) {
            lastError = `cloudflared binary not runnable (${bin}): ${error.message ?? error}`
            log(lastError)
            finish(false)
            return
          }
          log(`cloudflared detected: ${String(stdout ?? '').trim() || 'unknown version'}`)
          finish(true)
        })
      } catch (error) {
        lastError = error?.message ?? String(error)
        finish(false)
      }
    })

  const start = async () => {
    if (config.tunnelEnabled !== true) return status()
    if (child !== undefined) return status()
    if (config.tunnelMode === 'token' && config.tunnelToken === '') {
      lastError = 'tunnelMode=token requires tunnelToken'
      log(lastError)
      return status()
    }
    const myGeneration = generation
    const ok = await detectBinary()
    if (!ok) return status()
    // await 期间发生过 stop()（或新一轮 start()）：本调用已过期，放弃启动，不覆盖 stopping。
    if (myGeneration !== generation || stopping) return status()
    stopping = false
    spawnTunnel()
    return status()
  }

  const stop = () => {
    generation += 1
    stopping = true
    clearTimers()
    // 停止即重置降级状态：下次 start 重新从 config 协议开始（UDP 掐断可能是暂时的）。
    protocolOverride = undefined
    quicFailures = 0
    const running = child
    if (running === undefined) return Promise.resolve()
    try {
      running.kill()
    } catch {
      /* ignore */
    }
    if (process.platform === 'win32') {
      // Windows 下 kill() 不保证收掉整棵进程树；宽限 2s 后 taskkill 兜底。
      killTimer = setTimeout(() => {
        killTimer = undefined
        if (running.exitCode !== null && running.exitCode !== undefined) return
        try {
          execFile('taskkill', ['/pid', String(running.pid), '/T', '/F'], { windowsHide: true }, () => {})
        } catch {
          /* ignore */
        }
      }, KILL_GRACE_MS)
      if (typeof killTimer.unref === 'function') killTimer.unref()
    }
    return Promise.resolve()
  }

  return { start, stop, status, url: () => currentUrl }
}
