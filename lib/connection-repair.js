// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 「刷新即自愈」的 PC 侧实现：把 Cloudflare Tunnel 服务切到 http2 并验证公网入口。
 *
 * 只在 DSH 以管理员权限运行、且请求来自已配对设备时才应调用（鉴权在 routes.js）。
 * cloudflared 2026 版不再支持 `--protocol http2`；正确做法是设置机器级环境变量
 * TUNNEL_TRANSPORT_PROTOCOL=http2，再重启服务。这里不读取、不回传 token 内容。
 */
import { execFile } from 'node:child_process'

import { probeUrl } from './cloudflared.js'

const SERVICE = 'cloudflared'
export const TRANSPORT_ENV_NAME = 'TUNNEL_TRANSPORT_PROTOCOL'
export const TRANSPORT_ENV_VALUE = 'http2'
export const MACHINE_ENV_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'

const run = (bin, args, timeoutMs = 15000) =>
  new Promise((resolve) => {
    try {
      execFile(bin, args, { windowsHide: true, timeout: timeoutMs }, (error, stdout, stderr) => {
        resolve({
          ok: error === null,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error: error === null ? undefined : String(error?.message ?? error),
        })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: '', error: String(error?.message ?? error) })
    }
  })

/** 纯函数：解析 `reg query` 输出里的 REG_SZ 值；没有该值时返回 null。 */
export function parseRegEnvValue(output) {
  const text = String(output ?? '')
  if (!new RegExp(`\\b${TRANSPORT_ENV_NAME}\\b`, 'i').test(text)) return null
  const match = /REG(?:_SZ|_EXPAND_SZ|_BINARY|_DWORD)\s+(\S+)/i.exec(text)
  return match?.[1] ?? ''
}

async function readMachineEnv(runFn = run) {
  const query = await runFn('reg.exe', ['query', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME], 10000)
  if (!query.ok) return null
  return parseRegEnvValue(query.stdout)
}

async function writeMachineEnv(value, runFn = run) {
  if (value === null) {
    return runFn('reg.exe', ['delete', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME, '/f'], 10000)
  }
  return runFn('reg.exe', ['add', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME, '/t', 'REG_SZ', '/d', value, '/f'], 10000)
}

/**
 * C-11b：识别 reg/sc 的权限失败码（zh/en 常见形态），供 needsAdmin 归因。
 * 模式与 cloudflare-setup.js 的 needsAdmin 探测保持同源。
 */
export function permissionDenied(text) {
  return /access is denied|拒绝访问|requires elevation|as an administrator|以管理员身份|管理员|error\s*5\b|code\s*5\b/i.test(String(text ?? ''))
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function serviceStateInner() {
  const query = await run('sc.exe', ['query', SERVICE], 10000)
  const text = `${query.stdout}\n${query.stderr}`
  if (/STATE\s*:\s*\d+\s+RUNNING/i.test(text)) return 'running'
  if (/STATE\s*:\s*\d+\s+STOPPED/i.test(text)) return 'stopped'
  if (/1060|does not exist|未安装/i.test(text)) return 'missing'
  return 'pending'
}
export { serviceStateInner as serviceState }

/**
 * 服务处于停止态时的拉起（看门狗用）：最多 3 轮 `sc start` + 等待 running。
 * STOP_PENDING 期间 `sc start` 会被 SCM 拒绝，下一轮重试即可。
 */
export async function startStoppedService({ runFn = run, stateFn = serviceStateInner, waitFn = waitForState } = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await stateFn()) === 'running') return true
    await runFn('sc.exe', ['start', SERVICE], 30000)
    if (await waitFn('running', 25000, stateFn)) return true
  }
  return false
}

async function waitForState(target, timeoutMs = 20000, stateFn = serviceStateInner) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await stateFn()) === target) return true
    await sleep(500)
  }
  return false
}

/**
 * 重启 cloudflared 服务。deps 仅为单测注入。
 *
 * 2026-12-13 事故复盘：旧实现在 `sc stop` 后只等 20s，等不到 stopped 就直接
 * return false，从不执行 `sc start`——而 cloudflared 优雅退出实测约 29s，
 * 于是「刷新即自愈」反而把健康隧道永久留在停止态。现在：
 * 1) stopped 等待放宽到 45s，且超时不放弃；
 * 2) 无论等待结果如何，都进入启动重试环（STOP_PENDING 下 `sc start` 会被
 *    SCM 拒绝，下一轮重试即可）；
 * 3) 任一轮发现已 running 即视为成功。
 */
export async function restartService({ runFn = run, stateFn = serviceStateInner, waitFn = waitForState } = {}) {
  const stopped = await runFn('sc.exe', ['stop', SERVICE], 15000)
  // 2026-12-30 事故复盘：DSH 非管理员运行时 `sc stop` 被拒（Access is denied），
  // 服务根本没停；旧实现继续等 45s 后发现「还在 running」就 return true，
  // 看门狗据此推送「已自动恢复」假通知，每 3 分钟一次无限循环。这里立即失败。
  if (stopped.ok !== true && permissionDenied(`${stopped.stderr}\n${stopped.error}`)) return false
  await waitFn('stopped', 45000, stateFn)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if ((await stateFn()) === 'running') return true
    await runFn('sc.exe', ['start', SERVICE], 30000)
    if (await waitFn('running', 25000, stateFn)) return true
  }
  return false
}

async function verifyPublic(url, attempts = 6, delayMs = 2500) {
  for (let index = 0; index < attempts; index += 1) {
    if (await probeUrl(url, 5000)) return true
    if (index < attempts - 1) await sleep(delayMs)
  }
  return false
}

/**
 * 修复并验证 Cloudflare 命名隧道。
 * 返回 { ok, changed, reachable, oldEnv, newEnv, error }。
 * deps 仅为单测注入（serviceState/readMachineEnv/writeMachineEnv/restartService/verifyPublic）。
 */
export async function repairCloudflaredConnection({ publicBase = '', attempts = 6, deps = {} } = {}) {
  const stateFn = deps.serviceState ?? serviceStateInner
  // C-11b：所有默认服务操作经过 guardedRun，权限失败码（access denied / 拒绝访问 /
  // 要求提升）就地归因 needsAdmin——宿主 DSH 没有以管理员运行时最常见的失败形态。
  const baseRunFn = deps.runFn ?? run
  let adminBlocked = false
  const guardedRun = (bin, args, timeoutMs) =>
    baseRunFn(bin, args, timeoutMs).then((executed) => {
      if (executed.ok !== true && permissionDenied(`${executed.stderr}\n${executed.error}`)) adminBlocked = true
      return executed
    })
  const readEnvFn = deps.readMachineEnv ?? (() => readMachineEnv(guardedRun))
  const writeEnvFn = deps.writeMachineEnv ?? ((value) => writeMachineEnv(value, guardedRun))
  const restartFn = deps.restartService ?? (() =>
    restartService({ runFn: guardedRun, stateFn: deps.stateFn ?? serviceStateInner, waitFn: deps.waitFn ?? waitForState }))
  const verifyFn = deps.verifyPublic ?? verifyPublic
  const result = {
    ok: false,
    changed: false,
    reachable: false,
    oldEnv: null,
    newEnv: TRANSPORT_ENV_VALUE,
    error: '',
    needsAdmin: false,
  }

  const state = await stateFn()
  if (state === 'pending') {
    result.error = 'service-state-unknown'
    result.needsAdmin = adminBlocked
    return result
  }

  result.oldEnv = await readEnvFn()
  if (result.oldEnv !== TRANSPORT_ENV_VALUE) {
    const wrote = await writeEnvFn(TRANSPORT_ENV_VALUE)
    if (!wrote.ok) {
      result.error = `env-write-failed: ${wrote.stderr || wrote.error || ''}`.trim()
      result.needsAdmin = adminBlocked
      return result
    }
    result.changed = true
  }

  // 幂等保护：没有配置改动、服务在跑、公网已通时直接返回——顶栏刷新
  // 不该把一条健康隧道抖停（自愈端点被连点/误点时的主要风险来源）。
  if (!result.changed && state === 'running' && (await verifyFn(publicBase, 1, 0))) {
    result.ok = true
    result.reachable = true
    return result
  }

  const restarted = await restartFn()
  if (!restarted) {
    result.error = 'service-restart-failed'
  }

  result.reachable = await verifyFn(publicBase, attempts)
  if (result.reachable) {
    result.ok = true
    result.error = ''
    return result
  }

  // 验证失败：环境变量有改动就回滚；本来就是 http2 则只报告未恢复。
  if (result.changed) {
    await writeEnvFn(result.oldEnv)
    await restartFn()
    result.changed = false
  }
  result.ok = false
  if (result.error === '') result.error = 'public-unreachable'
  result.needsAdmin = adminBlocked
  return result
}
