// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 「刷新即自愈」的 PC 侧实现：把 Cloudflare Tunnel 服务切到 http2 并验证公网入口。
 *
 * 只在 DSH 以管理员权限运行、且请求来自已配对设备时才应调用（鉴权在 routes.js）。
 * 不读取、不回传 token 文件内容；只读取系统服务命令行并按需插入 --protocol http2。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

import { probeUrl } from './cloudflared.js'

const SERVICE = 'cloudflared'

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

/** 纯函数：解析 `sc qc cloudflared` 输出里的 BINARY_PATH_NAME。 */
export function parseServiceBinPath(output) {
  const text = String(output ?? '')
  const line = text.split(/\r?\n/).find((item) => /BINARY_PATH_NAME/i.test(item))
  if (!line) return ''
  return line.replace(/^[^:]*:/, '').trim()
}

/** 纯函数：幂等地把服务命令行切到 http2；已是 http2 则原样返回。 */
export function desiredServiceBinPath(current) {
  const input = String(current ?? '').trim()
  if (input === '') return ''
  if (/--protocol\s+http2\b/i.test(input)) return input
  if (/\btunnel\b/i.test(input)) {
    return input.replace(/\btunnel(?:\s+--protocol\s+\S+)?/i, 'tunnel --protocol http2')
  }
  return input
}

function backupDir() {
  const dir = path.join(os.homedir(), '.dsh', 'mobile-bridge-repair')
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    /* ignore */
  }
  return dir
}

function saveBackup(binPath) {
  try {
    const file = path.join(backupDir(), `cloudflared-binpath-${Date.now()}.txt`)
    fs.writeFileSync(file, binPath, { mode: 0o600 })
    return file
  } catch {
    return ''
  }
}

async function serviceConfig(desired) {
  return run('sc.exe', ['config', SERVICE, 'binPath=', desired], 15000)
}

async function restartService() {
  await run('sc.exe', ['stop', SERVICE], 15000)
  const started = await run('sc.exe', ['start', SERVICE], 20000)
  return started.ok
}

async function verifyPublic(url, attempts = 6, delayMs = 2500) {
  for (let index = 0; index < attempts; index += 1) {
    if (await probeUrl(url, 5000)) return true
    if (index < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs))
  }
  return false
}

/**
 * 修复并验证 Cloudflare 命名隧道。
 * 返回 { ok, changed, oldBinPath, newBinPath, reachable, backupFile, error }。
 */
export async function repairCloudflaredConnection({ publicBase = '', attempts = 6 } = {}) {
  const result = {
    ok: false,
    changed: false,
    oldBinPath: '',
    newBinPath: '',
    reachable: false,
    backupFile: '',
    error: '',
  }
  const query = await run('sc.exe', ['qc', SERVICE], 10000)
  const combined = `${query.stdout}\n${query.stderr}`
  if (!query.ok || /1060|does not exist|指定的服务未安装/i.test(combined)) {
    result.error = 'service-not-installed'
    return result
  }
  const oldBinPath = parseServiceBinPath(query.stdout)
  if (oldBinPath === '') {
    result.error = 'binpath-not-found'
    return result
  }
  const desired = desiredServiceBinPath(oldBinPath)
  result.oldBinPath = oldBinPath
  result.newBinPath = desired

  let backupFile = ''
  if (desired !== oldBinPath) {
    backupFile = saveBackup(oldBinPath)
    result.backupFile = backupFile
    const configured = await serviceConfig(desired)
    if (!configured.ok) {
      result.error = `config-failed: ${configured.stderr || configured.error || ''}`.trim()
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

  // 验证失败：有改动就回滚；本来就是 http2 则只报告未恢复。
  if (result.changed) {
    await serviceConfig(oldBinPath)
    await restartService()
  }
  result.ok = false
  if (result.error === '') result.error = 'public-unreachable'
  return result
}
