// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 连接器能力登记表（PRD M6-F6 / M10-F1）：每个连接器显式声明
 * capabilities / scopes / credentials / risk / rate，安装与授权面按此自检，
 * 不允许隐式扩大权限。
 */

const CONNECTOR_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const CAPABILITIES = new Set(['read', 'draft', 'write'])
const RISKS = new Set(['read', 'write'])

export const BUILTIN_CONNECTORS = [
  {
    id: 'webhook-in',
    kind: 'webhook',
    capabilities: ['read'],
    scopes: ['webhook:receive'],
    credentials: { required: true, envVar: 'DSH_PERSONAL_AGENT_WEBHOOK_SECRET' },
    risk: 'read',
    rateLimitPerMinute: 120,
  },
  {
    id: 'calendar-ics',
    kind: 'calendar',
    capabilities: ['read'],
    scopes: ['calendar:read'],
    credentials: { required: false },
    risk: 'read',
    rateLimitPerMinute: 4,
  },
  {
    id: 'http-read',
    kind: 'connector',
    capabilities: ['read'],
    scopes: ['http:get'],
    credentials: { required: false },
    risk: 'read',
    rateLimitPerMinute: 4,
  },
  {
    id: 'email-imap',
    kind: 'email',
    capabilities: ['read'],
    scopes: ['email:read'],
    credentials: { required: true, envVar: 'DSH_PERSONAL_AGENT_EMAIL_PASSWORD' },
    risk: 'read',
    rateLimitPerMinute: 4,
  },
  {
    // IM 入站只读；开启出站回复时由装配处按 write 能力重新登记。
    id: 'telegram-bot',
    kind: 'im',
    capabilities: ['read'],
    scopes: ['im:read'],
    credentials: { required: true, envVar: 'DSH_PERSONAL_AGENT_TELEGRAM_TOKEN' },
    risk: 'read',
    rateLimitPerMinute: 60,
  },
  {
    id: 'mcp',
    kind: 'connector',
    capabilities: ['read', 'write'],
    scopes: ['mcp:tools'],
    credentials: { required: false },
    risk: 'write',
    rateLimitPerMinute: 60,
  },
]

export function createConnectorRegistry(initial = BUILTIN_CONNECTORS) {
  const connectors = new Map()
  const register = (descriptor) => {
    if (descriptor === null || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
      throw Object.assign(new Error('invalid-connector'), { code: 'invalid-connector' })
    }
    const id = descriptor.id
    if (typeof id !== 'string' || !CONNECTOR_ID.test(id)) {
      throw Object.assign(new Error('invalid-connector-id'), { code: 'invalid-connector-id' })
    }
    const capabilities = Array.isArray(descriptor.capabilities) ? descriptor.capabilities : []
    if (capabilities.length === 0 || capabilities.some((item) => !CAPABILITIES.has(item))) {
      throw Object.assign(new Error('invalid-connector-capabilities'), { code: 'invalid-connector-capabilities' })
    }
    const scopes = Array.isArray(descriptor.scopes) ? descriptor.scopes.filter((s) => typeof s === 'string' && s.length > 0 && s.length <= 80) : []
    if (scopes.length === 0) {
      throw Object.assign(new Error('invalid-connector-scopes'), { code: 'invalid-connector-scopes' })
    }
    const risk = RISKS.has(descriptor.risk) ? descriptor.risk : null
    if (risk === null) {
      throw Object.assign(new Error('invalid-connector-risk'), { code: 'invalid-connector-risk' })
    }
    // 能力强于 read 的连接器必须标为 write，避免通过能力声明绕过写审批。
    const effectiveRisk = capabilities.some((item) => item !== 'read') ? 'write' : risk
    const normalized = {
      id,
      kind: typeof descriptor.kind === 'string' && descriptor.kind.length > 0 ? descriptor.kind.slice(0, 40) : 'connector',
      capabilities: [...new Set(capabilities)],
      scopes: [...new Set(scopes)],
      credentials: descriptor.credentials && typeof descriptor.credentials === 'object'
        ? {
            required: descriptor.credentials.required === true,
            envVar: typeof descriptor.credentials.envVar === 'string' ? descriptor.credentials.envVar.slice(0, 120) : null,
          }
        : { required: false, envVar: null },
      risk: effectiveRisk,
      rateLimitPerMinute: Number.isFinite(Number(descriptor.rateLimitPerMinute)) && Number(descriptor.rateLimitPerMinute) > 0
        ? Math.floor(Number(descriptor.rateLimitPerMinute))
        : 60,
      enabled: descriptor.enabled !== false,
      status: descriptor.status ?? 'unknown',
    }
    connectors.set(id, normalized)
    return normalized
  }

  for (const item of initial ?? []) register(item)

  return {
    register,
    get: (id) => connectors.get(id) ?? null,
    list: () => [...connectors.values()],
    setStatus: (id, status) => {
      const item = connectors.get(id)
      if (item === undefined) return false
      item.status = typeof status === 'string' ? status.slice(0, 80) : 'unknown'
      return true
    },
    setEnabled: (id, enabled) => {
      const item = connectors.get(id)
      if (item === undefined) return false
      item.enabled = enabled === true
      return true
    },
  }
}
