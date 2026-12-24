// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 出站 webhook 动作（PRD M6-F1 的 webhook 内置动作）。
 *
 * 安全约束：
 * 1. 只允许 https，且禁止把凭据写进 URL。
 * 2. 解析后的地址必须是公网地址：loopback、私网、链路本地（含云元数据 169.254.169.254）、
 *    组播与保留段一律拒绝，防止规则变成 SSRF 探针。
 * 3. 不跟随重定向，5 秒超时，响应体截断后只作为决策元数据。
 */
import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'

const error = (code, detail) => Object.assign(new Error(detail === undefined ? code : `${code}: ${detail}`), { code })

const ipv4Parts = (address) => {
  const parts = address.split('.').map(Number)
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null
  return parts
}

const isBlockedV4 = (address) => {
  const parts = ipv4Parts(address)
  if (parts === null) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

/** 判断一个 IP 是否属于不允许出站的地址段（v4 私网/保留，v6 loopback/链路本地/ULA）。 */
export function isBlockedAddress(address) {
  if (typeof address !== 'string' || address === '') return true
  const family = isIP(address)
  if (family === 4) return isBlockedV4(address)
  if (family === 6) {
    const text = address.toLowerCase()
    // IPv4 映射地址按 v4 判定，避免 ::ffff:127.0.0.1 绕过。
    const mapped = text.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped !== null) return isBlockedV4(mapped[1])
    if (text === '::1' || text === '::') return true
    if (text.startsWith('fe80') || text.startsWith('fc') || text.startsWith('fd')) return true
    if (text.startsWith('ff')) return true
    return false
  }
  return true
}

/**
 * 校验 URL：https、无内嵌凭据、解析结果全为公网地址。
 * resolveHost 可注入，便于测试；默认走系统 DNS。
 */
export async function assertPublicUrl(url, { resolveHost = lookup } = {}) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    throw error('invalid-webhook-url')
  }
  if (parsed.protocol !== 'https:') throw error('webhook-requires-https')
  if (parsed.username !== '' || parsed.password !== '') throw error('webhook-url-credentials')
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (hostname === '' || hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw error('blocked-webhook-address', hostname)
  }
  const addresses = []
  if (isIP(hostname) !== 0) {
    addresses.push(hostname)
  } else {
    const resolved = await resolveHost(hostname, { all: true })
    for (const entry of Array.isArray(resolved) ? resolved : [resolved]) {
      if (entry !== null && typeof entry === 'object' && typeof entry.address === 'string') addresses.push(entry.address)
    }
    if (addresses.length === 0) throw error('webhook-address-unresolved', hostname)
  }
  for (const address of addresses) {
    if (isBlockedAddress(address)) throw error('blocked-webhook-address', address)
  }
  return parsed
}

/**
 * POST JSON 到已校验的地址。fetchImpl 可注入；响应正文最多保留 2000 字符。
 * 失败一律抛带 code 的错误，调用方只记录错误码，不记录正文。
 */
export async function sendWebhook({ url, body, idempotencyKey, timeoutMs = 5000, fetchImpl = fetch, resolveHost } = {}) {
  const parsed = await assertPublicUrl(url, resolveHost === undefined ? {} : { resolveHost })
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {})
  const headers = { 'content-type': 'application/json' }
  // 幂等键让接收方可以安全去重：同一规则对同一事件重试时键不变（PRD M6-F7）。
  if (typeof idempotencyKey === 'string' && idempotencyKey !== '') headers['idempotency-key'] = idempotencyKey
  let response
  try {
    response = await fetchImpl(parsed.toString(), {
      method: 'POST',
      headers,
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (cause) {
    throw error('webhook-request-failed', cause?.message ?? String(cause))
  }
  const text = typeof response.text === 'function' ? (await response.text()).slice(0, 2000) : ''
  if (response.ok !== true) throw error('webhook-http-error', String(response.status))
  return { status: response.status, body: text }
}
