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

async function readMachineEnv() {
  const query = await run('reg.exe', ['query', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME], 10000)
  if (!query.ok) return null
  return parseRegEnvValue(query.stdout)
}

async function writeMachineEnv(value) {
  if (value === null) {
    return run('reg.exe', ['delete', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME, '/f'], 10000)
  }
  return run('reg.exe', ['add', MACHINE_ENV_KEY, '/v', TRANSPORT_ENV_NAME, '/t', 'REG_SZ', '/d', value, '/f'], 10000)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function serviceState() {
  const query = await run('sc.exe', ['query', SERVICE], 10000)
  const text = `${query.stdout}\n${query.stderr}`
  if (/STATE\s*:\s*\d+\s+RUNNING/i.test(text)) return 'running'
  if (/STATE\s*:\s*\d+\s+STOPPED/i.test(text)) return 'stopped'
  return 'pending'
}

async function waitForState(target, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await serviceState()) === target) return true
    await sleep(500)
  }
  return false
}

async function restartService() {
  await run('sc.exe', ['stop', SERVICE], 15000)
  if (!(await waitForState('stopped', 20000))) return false
  // 偶发启动较慢/SCM 报 1053 但随后成功，这里按状态为准，必要时重试一次。
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await run('sc.exe', ['start', SERVICE], 30000)
    if (await waitForState('running', 25000)) return true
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
 */
export async function repairCloudflaredConnection({ publicBase = '', attempts = 6 } = {}) {
  const result = {
    ok: false,
    changed: false,
    reachable: false,
    oldEnv: null,
    newEnv: TRANSPORT_ENV_VALUE,
    error: '',
  }

  const state = await serviceState()
  if (state === 'pending') {
    result.error = 'service-state-unknown'
    return result
  }

  result.oldEnv = await readMachineEnv()
  if (result.oldEnv !== TRANSPORT_ENV_VALUE) {
    const wrote = await writeMachineEnv(TRANSPORT_ENV_VALUE)
    if (!wrote.ok) {
      result.error = `env-write-failed: ${wrote.stderr || wrote.error || ''}`.trim()
      return result
    }
    result.changed = true
  }

  const restarted = await restartService()
  if (!restarted) {
    result.error = 'service-restart-failed'
  }

  result.reachable = await verifyPublic(publicBase, attempts)
  if (result.reachable) {
    result.ok = true
    result.error = ''
    return result
  }

  // 验证失败：环境变量有改动就回滚；本来就是 http2 则只报告未恢复。
  if (result.changed) {
    await writeMachineEnv(result.oldEnv)
    await restartService()
    result.changed = false
  }
  result.ok = false
  if (result.error === '') result.error = 'public-unreachable'
  return result
}
