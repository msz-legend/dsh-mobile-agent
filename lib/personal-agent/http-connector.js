// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 只读 HTTP 连接器（PRD M6-F6）：仅 GET 公网 https 地址，声明只读能力，
 * 结果归一化为外部事件后走 ingestExternal 的持久化、幂等与规则路径。
 */
import { createHash } from 'node:crypto'
import { assertPublicUrl } from './outbound-webhook.js'

const MAX_ITEMS = 20
const MAX_BODY_CHARS = 20_000
const MAX_TEXT_CHARS = 1000

const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16)

const asText = (value) => {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

/** 把 JSON 数组、{items:[...]} 或按行文本归一化为有稳定 id 的条目。 */
export function normalizeHttpItems(body, { fetchedAt = Date.now(), url = '' } = {}) {
  let source = body
  if (typeof body === 'string') {
    const trimmed = body.trim()
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        source = JSON.parse(trimmed)
      } catch {
        source = null
      }
    } else {
      source = trimmed === '' ? [] : trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
    }
  }
  let rows = []
  if (Array.isArray(source)) rows = source
  else if (source !== null && typeof source === 'object' && Array.isArray(source.items)) rows = source.items
  else if (source !== null && typeof source === 'object') rows = [source]
  return rows.slice(0, MAX_ITEMS).map((row, index) => {
    const item = row !== null && typeof row === 'object' ? row : { text: asText(row) }
    const id = typeof item.id === 'string' && item.id !== ''
      ? item.id.slice(0, 120)
      : digest(`${url}|${fetchedAt}|${index}|${asText(item)}`)
    const title = asText(item.title ?? item.name ?? item.subject ?? '').slice(0, 200)
    const text = asText(item.text ?? item.body ?? item.summary ?? item.description ?? item.content ?? item).slice(0, MAX_TEXT_CHARS)
    const occurredAt = Number.isFinite(Number(item.occurredAt)) ? Math.floor(Number(item.occurredAt))
      : typeof item.publishedAt === 'string' && Number.isFinite(Date.parse(item.publishedAt)) ? Date.parse(item.publishedAt)
        : fetchedAt
    const link = typeof item.link === 'string' && item.link.startsWith('https://') ? item.link.slice(0, 500) : null
    return { id, title, text, occurredAt, link }
  })
}

export function createHttpConnector({ fetchImpl = fetch, resolveHost, timeoutMs = 5000, maxBytes = MAX_BODY_CHARS } = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw Object.assign(new Error('invalid-http-timeout'), { code: 'invalid-http-timeout' })

  const read = async (url, { headers = {} } = {}) => {
    const parsed = await assertPublicUrl(url, resolveHost === undefined ? {} : { resolveHost })
    let response
    try {
      response = await fetchImpl(parsed.toString(), {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (cause) {
      throw Object.assign(new Error(`http-request-failed: ${cause?.message ?? String(cause)}`), { code: 'http-request-failed' })
    }
    if (response.ok !== true) {
      throw Object.assign(new Error(`http-status-${response.status}`), { code: 'http-status-error', status: response.status })
    }
    const raw = typeof response.text === 'function' ? await response.text() : ''
    const truncated = raw.length > maxBytes
    const body = truncated ? raw.slice(0, maxBytes) : raw
    return {
      url: parsed.toString(),
      status: response.status,
      contentType: typeof response.headers?.get === 'function' ? (response.headers.get('content-type') ?? '') : '',
      body,
      truncated,
      fetchedAt: Date.now(),
    }
  }

  /** 拉取并投递给门面；返回逐条结果，单条失败不影响后续条目。 */
  const poll = async ({ url, agent, sourceId = 'http-read', kind = 'http-item', headers = {} } = {}) => {
    const page = await read(url, { headers })
    const items = normalizeHttpItems(page.body, { fetchedAt: page.fetchedAt, url: page.url })
    let ingested = 0
    let duplicate = 0
    let failed = 0
    for (const item of items) {
      const result = await agent.ingestExternal({
        sourceId,
        eventId: `${digest(page.url)}:${item.id}`,
        kind,
        occurredAt: item.occurredAt,
        privacyClass: 'content',
        payload: { title: item.title, text: item.text, link: item.link, sourceUrl: page.url },
      })
      if (result.accepted === true) {
        ingested += 1
        if (result.duplicate === true) duplicate += 1
      } else failed += 1
    }
    return { ok: true, url: page.url, fetched: items.length, ingested, duplicate, failed, truncated: page.truncated }
  }

  return { read, poll }
}
