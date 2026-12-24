// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * IM Bot 连接器（Telegram 长轮询）测试：形状归一化、白名单过滤、offset 推进、
 * 出站默认关闭与错误路径，外加一条走真实持久化管道的集成用例。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createTelegramConnector, normalizeTelegramMessage } from '../lib/personal-agent/im-bot.js'
import { BUILTIN_CONNECTORS } from '../lib/personal-agent/connector-registry.js'

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef'
const messageUpdate = (updateId, chatId, overrides = {}) => ({
  update_id: updateId,
  message: {
    message_id: updateId,
    date: 1700000000,
    chat: { id: Number(chatId), type: 'private' },
    from: { id: 999, first_name: 'Ann' },
    text: 'hello',
    ...overrides,
  },
})

function fakeFetch(responses) {
  const calls = []
  const impl = async (url, init) => {
    calls.push({ url: String(url), init })
    const next = responses.shift()
    if (next instanceof Error) throw next
    return {
      ok: true,
      status: 200,
      json: async () => next ?? { ok: true, result: [] },
    }
  }
  impl.calls = calls
  return impl
}

const collectingAgent = () => {
  const ingested = []
  return {
    ingested,
    agent: {
      ingestExternal: async (input) => {
        ingested.push(input)
        return { ok: true, accepted: true }
      },
    },
  }
}

test('normalizeTelegramMessage 覆盖普通消息、频道帖与无效形状', () => {
  const msg = normalizeTelegramMessage(messageUpdate(10, '-100123'))
  assert.equal(msg.eventId, 'tg-10')
  assert.equal(msg.kind, 'im-message')
  assert.equal(msg.privacyClass, 'content')
  assert.equal(msg.occurredAt, 1700000000 * 1000)
  assert.equal(msg.payload.chatId, '-100123')
  assert.equal(msg.payload.senderId, '999')
  const channel = normalizeTelegramMessage({
    update_id: 11,
    channel_post: { message_id: 2, date: 1700000001, chat: { id: -1009, title: 'News', type: 'channel' }, caption: 'photo note' },
  })
  assert.equal(channel.payload.chatTitle, 'News')
  assert.equal(channel.payload.text, 'photo note')
  assert.equal(channel.payload.senderId, '')
  assert.equal(normalizeTelegramMessage(null), null)
  assert.equal(normalizeTelegramMessage({ update_id: 12 }), null)
  assert.equal(normalizeTelegramMessage({ message: { chat: { id: 1 } } }), null)
})

test('pollOnce 只投递白名单会话，offset 推进覆盖全部更新', async () => {
  const { agent, ingested } = collectingAgent()
  const fetchImpl = fakeFetch([
    { ok: true, result: [messageUpdate(102, '555'), messageUpdate(101, '777', { text: 'x'.repeat(1200) })] },
    { ok: true, result: [] },
  ])
  const connector = createTelegramConnector({
    token: TOKEN,
    chatAllowlist: ['777'],
    agent,
    fetchImpl,
    longPollTimeoutSeconds: 5,
  })
  const first = await connector.pollOnce()
  assert.deepEqual(first, { ok: true, seen: 2, ingested: 1, skipped: 1 })
  assert.equal(ingested.length, 1)
  assert.equal(ingested[0].sourceId, 'telegram-bot')
  assert.equal(ingested[0].eventId, 'tg-101')
  assert.equal(ingested[0].payload.text.length, 1200, '连接器原样投递，长度裁剪由 ingestExternal 负责')
  // 乱序更新也要把游标推到最大 update_id，且不重复拉旧消息。
  const second = await connector.pollOnce()
  assert.equal(second.ok, true)
  const secondUrl = new URL(fetchImpl.calls[1].url)
  assert.equal(secondUrl.searchParams.get('offset'), '103')
  assert.equal(secondUrl.searchParams.get('allowed_updates'), JSON.stringify(['message', 'channel_post']))
})

test('出站回复默认关闭；开启后仅允许白名单会话', async () => {
  const { agent } = collectingAgent()
  const fetchImpl = fakeFetch([])
  const closed = createTelegramConnector({ token: TOKEN, chatAllowlist: ['777'], agent, fetchImpl })
  assert.deepEqual(await closed.reply({ chatId: '777', text: 'hi' }), { ok: false, error: 'im-outbound-disabled' })
  assert.equal(fetchImpl.calls.length, 0)

  const openFetch = fakeFetch([{ ok: true, result: {} }, { ok: true, result: {} }])
  const open = createTelegramConnector({ token: TOKEN, chatAllowlist: ['777'], agent, fetchImpl: openFetch, outbound: true })
  assert.deepEqual(await open.reply({ chatId: '777', text: '已处理' }), { ok: true })
  const call = openFetch.calls[0]
  assert.match(call.url, /\/sendMessage$/)
  assert.equal(JSON.parse(call.init.body).chat_id, '777')
  assert.equal(JSON.parse(call.init.body).disable_web_page_preview, true)
  assert.deepEqual(await open.reply({ chatId: '888', text: 'hi' }), { ok: false, error: 'im-chat-not-allowed' })
  assert.deepEqual(await open.reply({ chatId: '777', text: '   ' }), { ok: false, error: 'im-empty-reply' })
})

test('配置与错误路径：令牌形状、白名单必填、API 与网络错误可重试', async () => {
  const { agent } = collectingAgent()
  assert.throws(() => createTelegramConnector({ token: 'garbage', chatAllowlist: ['1'], agent }), /im-token-invalid/)
  assert.throws(() => createTelegramConnector({ token: TOKEN, chatAllowlist: [], agent }), /im-allowlist-required/)
  assert.throws(() => createTelegramConnector({ token: TOKEN, chatAllowlist: ['1'], agent: null }), /im-agent-required/)

  const rejected = createTelegramConnector({ token: TOKEN, chatAllowlist: ['1'], agent, fetchImpl: fakeFetch([{ ok: false, description: 'Unauthorized' }]) })
  assert.deepEqual(await rejected.pollOnce(), { ok: false, error: 'im-api-rejected' })

  const thrown = createTelegramConnector({ token: TOKEN, chatAllowlist: ['1'], agent, fetchImpl: fakeFetch([new Error('socket hang up')]) })
  assert.deepEqual(await thrown.pollOnce(), { ok: false, error: 'im-fetch-failed' })
})

test('Telegram 事件走真实持久化与规则管道（外部事件统一 webhook 语义）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-im-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const notified = []
  try {
    const agent = createPersonalAgent({
      rulesFilePath: join(dir, 'rules.json'),
      eventStore,
      notify: async (payload) => notified.push(payload),
      notifyPhone: async () => {},
    })
    const added = await agent.upsertRule({
      id: 'im-notify',
      trigger: { event: 'webhook' },
      conditions: {},
      action: { type: 'notify', title: '收到 IM 消息' },
      cooldownMs: 0,
      mode: 'execute',
    })
    assert.equal(added.ok, true)

    const connector = createTelegramConnector({
      token: TOKEN,
      chatAllowlist: ['777'],
      agent,
      fetchImpl: fakeFetch([{ ok: true, result: [messageUpdate(501, '777', { text: `提醒我明早开会 ${'x'.repeat(1200)}` })] }]),
    })
    const poll = await connector.pollOnce()
    assert.equal(poll.ok, true)
    assert.equal(poll.ingested, 1)
    assert.equal(notified.length, 1, JSON.stringify(eventStore.listDecisions?.() ?? notified))
    const events = eventStore.listEvents({ limit: 10 })
    assert.equal(events.length, 1)
    assert.equal(events[0].sourceId, 'telegram-bot')
    assert.equal(events[0].payload.kind, 'im-message')
    assert.equal(events[0].payload.text.length, 1000, '真实管道按 ingestExternal 裁剪正文')
    assert.equal(events[0].privacyClass, 'content')
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('telegram-bot 以只读能力登记进连接器注册表', () => {
  const entry = BUILTIN_CONNECTORS.find((item) => item.id === 'telegram-bot')
  assert.ok(entry)
  assert.deepEqual(entry.capabilities, ['read'])
  assert.deepEqual(entry.scopes, ['im:read'])
  assert.equal(entry.kind, 'im')
  assert.equal(entry.credentials.required, true)
})
