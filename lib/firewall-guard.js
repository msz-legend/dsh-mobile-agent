// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 防火墙守卫：检测 Windows 防火墙中「入站 + 阻止 + 已启用」且覆盖移动桥
 * 边缘端口（默认 8787）的规则——典型来源是 Codex 沙箱的离线隔离规则，它们
 * 出现期间手机的局域网通道会静默失败（2026-12 曾因此排查数小时）。
 *
 * 本模块只做「检测 + 显式移除」：不自动删。沙箱规则承载安全语义，自动删除
 * 等于替用户关掉隔离；移除入口只在设置页 loopback 路由里由人点击触发。
 */
import { execFile } from 'node:child_process'

const PS = 'powershell.exe'
const LIST_SCRIPT =
  "Get-NetFirewallRule -Direction Inbound -Action Block -Enabled True | ForEach-Object { " +
  "$pf = $_ | Get-NetFirewallPortFilter; " +
  "[pscustomobject]@{ name=$_.Name; display=$_.DisplayName; desc=$($_.Description); protocol=$pf.Protocol; localport=($pf.LocalPort -join ',') } " +
  "} | ConvertTo-Json -Compress"

const runPs = (script, timeoutMs = 20000) =>
  new Promise((resolve) => {
    try {
      execFile(PS, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: timeoutMs },
        (error, stdout, stderr) => resolve({ ok: error === null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: String(error?.message ?? error) })
    }
  })

/** 纯函数：localport 字段（'Any' / '8787' / '1024-2048' / '80,443'）是否覆盖目标端口。 */
export function portCovered(localPort, edgePort) {
  const port = Number(edgePort)
  if (!Number.isInteger(port) || port <= 0) return false
  const text = String(localPort ?? '').trim()
  if (text === '' || /^any$/i.test(text)) return true
  for (const chunk of text.split(',')) {
    const part = chunk.trim()
    if (part === '' || /^any$/i.test(part)) return true
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(part)
    if (range) {
      if (port >= Number(range[1]) && port <= Number(range[2])) return true
      continue
    }
    if (Number(part) === port) return true
  }
  return false
}

/** 纯函数：从 PowerShell JSON 输出里挑出覆盖 edgePort 的入站阻止规则。 */
export function parseBlockers(stdout, edgePort) {
  const text = String(stdout ?? '').trim()
  if (text === '') return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  return rows
    .filter((r) => r && typeof r.name === 'string' && portCovered(r.localport, edgePort))
    .map((r) => ({
      name: r.name,
      display: String(r.display ?? ''),
      desc: String(r.desc ?? ''),
      protocol: String(r.protocol ?? 'Any'),
      localport: String(r.localport ?? 'Any'),
    }))
}

/** 检测覆盖边缘端口的入站阻止规则；出错时返回 { ok:false, error }，绝不抛。 */
export async function detectInboundBlockers({ edgePort = 8787, runFn = runPs } = {}) {
  const result = await runFn(LIST_SCRIPT)
  if (!result.ok) return { ok: false, error: (result.stderr || 'powershell-failed').trim().slice(0, 300) }
  return { ok: true, blockers: parseBlockers(result.stdout, edgePort) }
}

/** 规则名要直接拼进 PowerShell 命令，只放行安全字符集。 */
const SAFE_RULE_NAME = /^[A-Za-z0-9_.{}-]{1,200}$/

/** 显式移除给定规则的副本（调用方已鉴权为 loopback + 人工触发）。 */
export async function removeInboundBlockers({ names = [], runFn = runPs } = {}) {
  const removed = []
  const rejected = []
  for (const name of names) {
    if (typeof name !== 'string' || !SAFE_RULE_NAME.test(name)) {
      rejected.push(String(name).slice(0, 80))
      continue
    }
    const script = `Remove-NetFirewallRule -Name '${name}' -ErrorAction Stop; 'OK'`
    const result = await runFn(script, 15000)
    if (result.ok && /OK/.test(result.stdout)) removed.push(name)
    else rejected.push(name)
  }
  return { ok: rejected.length === 0, removed, rejected }
}
