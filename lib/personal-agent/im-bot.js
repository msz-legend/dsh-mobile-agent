// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * IM Bot 连接器（PRD M1-F5 / M6-F6）：Telegram 长轮询入站，作为 IM 类连接器的
 * 第一种具体形态（假设记录在状态文档：首个 IM 用 Telegram Bot API，无需公网回调，
 * 钉钉/飞书等可复用同一投递形状接入）。
 *
 * 安全边界：
 * - 会话白名单必填：白名单外的消息只确认丢弃，不投递、不落库；
 * - 入站只读：本模块自身不做任何"替用户回复第三方"的默认行为，
 *   reply() 需要构造时显式开启 outbound 且目标仍在白名单内；
 * - 正文按 content 级投递，走 ingestExternal 的统一裁剪与注入防护路径。
 */

const TELEGRAM_API_BASE = 'https://api.telegram.org'
// Telegram 机器人令牌形状：数字 ID + 冒号 + _base64url 令牌，先做形状校验避免把垃圾串拼进 URL。
const BOT_TOKEN = /^(\d{4,}):[A-Za-z0-9_-]{20,}$/
const KIND = 'im-message'

function chatAllowed(allowlist, chatId) {
  return allowlist.has(chatId)
}

/**
 * 把一条 getUpdates 更新归一化成 ingestExternal 的入参形状。
 * 纯形状映射，不含白名单策略；结构不对或与消息无关的更新返回 null。
 */
export function normalizeTelegramMessage(update) {
  if (update === null || typeof update !== 'object') return null
  const updateId = Number(update.update_id)
  if (!Number.isFinite(updateId)) return null
  const message = update.message ?? update.channel_post ?? null
  if (message === null || typeof message !== 'object') return null
  const chat = message.chat
  if (chat === null || typeof chat !== 'object' || !Number.isFinite(Number(chat.id))) return null
  const date = Number(message.date)
  const text = typeof message.text === 'string' ? message.text : typeof message.caption === 'string' ? message.caption : ''
  return {
    eventId: `tg-${updateId}`,
    kind: KIND,
    occurredAt: Number.isFinite(date) ? date * 1000 : undefined,
    privacyClass: 'content',
    payload: {
      chatId: String(chat.id),
      senderId: message.from !== null && typeof message.from === 'object' && message.from.id !== undefined ? String(message.from.id) : '',
      chatTitle: typeof chat.title === 'string' ? chat.title.slice(0, 120) : typeof chat.username === 'string' ? chat.username.slice(0, 120) : '',
      text,
    },
  }
}

export function createTelegramConnector({
  token,
  chatAllowlist = [],
  agent,
  fetchImpl = globalThis.fetch,
  apiBase = TELEGRAM_API_BASE,
  outbound = false,
  timeoutMs = 40_000,
  longPollTimeoutSeconds = 25,
  errorBackoffMs = 15_000,
  log,
} = {}) {
  if (typeof token !== 'string' || !BOT_TOKEN.test(token)) {
    throw Object.assign(new Error('im-token-invalid'), { code: 'im-token-invalid' })
  }
  const allowlist = new Set((Array.isArray(chatAllowlist) ? chatAllowlist : []).map((item) => String(item).trim()).filter((item) => item !== ''))
  if (allowlist.size === 0) {
    throw Object.assign(new Error('im-allowlist-required'), { code: 'im-allowlist-required' })
  }
  if (agent === null || typeof agent !== 'object' || typeof agent.ingestExternal !== 'function') {
    throw Object.assign(new Error('im-agent-required'), { code: 'im-agent-required' })
  }
  const apiRoot = `${apiBase.replace(/\/+$/, '')}/bot${token}`
  let lastConfirmed = 0
  let running = false
  let stopRequested = false

  const call = async (method, { query = {}, body = null } = {}) => {
    const url = new URL(`${apiRoot}/${method}`)
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value))
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined
    const init = body === null
      ? { headers: { accept: 'application/json' }, ...(signal === undefined ? {} : { signal }) }
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          ...(signal === undefined ? {} : { signal }),
        }
    const response = await fetchImpl(url.toString(), init)
    if (response === null || typeof response !== 'object' || response.ok === false) {
      throw Object.assign(new Error(`im-http-${String(response?.status ?? 'error')}`), { code: 'im-http-error' })
    }
    const payload = await response.json()
    if (payload === null || typeof payload !== 'object' || payload.ok !== true) {
      throw Object.assign(new Error('im-api-rejected'), { code: 'im-api-rejected' })
    }
    return payload.result
  }

  /** 拉取一批更新并按白名单投递。返回统计供连接器状态与测试断言。 */
  const pollOnce = async () => {
    let result
    try {
      result = await call('getUpdates', {
        query: {
          ...(lastConfirmed > 0 ? { offset: lastConfirmed + 1 } : {}),
          timeout: longPollTimeoutSeconds,
          allowed_updates: JSON.stringify(['message', 'channel_post']),
        },
      })
    } catch (error) {
      log?.warn?.(`[personal-agent] telegram poll failed: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, error: error?.code ?? 'im-fetch-failed' }
    }
    const updates = Array.isArray(result) ? [...result].sort((a, b) => Number(a?.update_id ?? 0) - Number(b?.update_id ?? 0)) : []
    let ingested = 0
    let skipped = 0
    for (const update of updates) {
      const updateId = Number(update?.update_id)
      if (Number.isFinite(updateId) && updateId > lastConfirmed) lastConfirmed = updateId
      const normalized = normalizeTelegramMessage(update)
      if (normalized === null || !chatAllowed(allowlist, normalized.payload.chatId)) {
        skipped += 1
        continue
      }
      const outcome = await agent.ingestExternal({ sourceId: 'telegram-bot', ...normalized })
      if (outcome === null || typeof outcome !== 'object' || outcome.accepted === false) continue
      ingested += 1
    }
    return { ok: true, seen: updates.length, ingested, skipped }
  }

  const loop = async () => {
    if (running) return
    running = true
    while (!stopRequested) {
      const result = await pollOnce()
      if (stopRequested) break
      // 空轮询（长轮询内部已有 timeout 秒等待）立即续上；错误按退避等待。
      const waitMs = result.ok === true ? 0 : errorBackoffMs
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
    running = false
  }

  return {
    pollOnce,
    start: () => {
      if (stopRequested) return
      void loop()
    },
    stop: () => {
      stopRequested = true
    },
    isRunning: () => running,
    lastOffset: () => lastConfirmed,
    /**
     * 出站回复：仅在构造时显式开启 outbound 且目标会话在白名单内才发送。
     * 默认关闭，对应 PRD「直接发送默认需要审批」的最小落地：不开开关就没有发送路径。
     */
    reply: async ({ chatId, text }) => {
      if (outbound !== true) return { ok: false, error: 'im-outbound-disabled' }
      const target = String(chatId ?? '')
      if (!chatAllowed(allowlist, target)) return { ok: false, error: 'im-chat-not-allowed' }
      const body = typeof text === 'string' && text.trim() !== '' ? text.trim().slice(0, 4000) : ''
      if (body === '') return { ok: false, error: 'im-empty-reply' }
      try {
        await call('sendMessage', { body: { chat_id: target, text: body, disable_web_page_preview: true } })
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error?.code ?? 'im-send-failed' }
      }
    },
  }
}
