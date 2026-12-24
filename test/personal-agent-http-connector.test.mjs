// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/** 只读 HTTP 连接器与能力登记表（PRD M6-F6 / M10-F1）。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnectorRegistry } from '../lib/personal-agent/connector-registry.js'
import { createHttpConnector, normalizeHttpItems } from '../lib/personal-agent/http-connector.js'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

test('连接器登记表声明能力、范围、凭据与风险，写能力强制标 write', () => {
  const registry = createConnectorRegistry()
  const connectors = registry.list()
  assert.equal(connectors.length, 6) // webhook-in / calendar-ics / http-read / email-imap / telegram-bot / mcp
  assert.equal(registry.get('calendar-ics').risk, 'read')
  assert.equal(registry.get('http-read').capabilities[0], 'read')
  assert.equal(registry.get('mcp').risk, 'write')
  registry.register({ id: 'custom', capabilities: ['draft'], scopes: ['custom:draft'], risk: 'read', credentials: { required: false } })
  assert.equal(registry.get('custom').risk, 'write')
  assert.throws(() => registry.register({ id: 'BAD', capabilities: ['read'], scopes: ['a'], risk: 'read' }), /invalid-connector-id/)
  assert.equal(registry.setStatus('http-read', 'ok'), true)
  assert.equal(registry.get('http-read').status, 'ok')
})

test('归一化 JSON 数组、对象与纯文本，id 稳定', () => {
  const json = normalizeHttpItems(JSON.stringify([{ id: 'a1', title: '标题', text: '正文', publishedAt: '2026-01-01T00:00:00Z' }]), { fetchedAt: 1000, url: 'https://example.com/feed' })
  assert.equal(json.length, 1)
  assert.equal(json[0].id, 'a1')
  assert.equal(json[0].title, '标题')
  assert.equal(json[0].occurredAt, Date.parse('2026-01-01T00:00:00Z'))
  const text = normalizeHttpItems('第一行\n第二行', { fetchedAt: 1000, url: 'https://example.com/feed' })
  assert.equal(text.length, 2)
  assert.equal(normalizeHttpItems(text[0].text, { fetchedAt: 1000, url: 'https://example.com/feed' })[0].id, text[0].id)
})

test('只读拉取拒绝私网地址，公网结果经 ingestExternal 入库且可去重', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-http-conn-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore })
  try {
    const calls = []
    const connector = createHttpConnector({
      resolveHost: publicDns,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ items: [{ id: 'n1', title: '公告', text: '系统维护' }] }),
        }
      },
    })
    await assert.rejects(() => connector.read('http://example.com/feed'), /webhook-requires-https/)
    await assert.rejects(() => connector.read('https://127.0.0.1/feed'), /blocked-webhook-address/)
    await assert.rejects(() => connector.read('https://169.254.169.254/latest/meta-data'), /blocked-webhook-address/)
    assert.equal(calls.length, 0)

    const first = await connector.poll({ url: 'https://example.com/feed', agent })
    assert.equal(first.ok, true)
    assert.equal(first.fetched, 1)
    assert.equal(first.ingested, 1)
    assert.equal(first.duplicate, 0)
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.redirect, 'error')

    const second = await connector.poll({ url: 'https://example.com/feed', agent })
    assert.equal(second.ingested, 1)
    assert.equal(second.duplicate, 1)
    assert.equal(eventStore.listEvents({ limit: 10 }).length, 1)
    const [event] = eventStore.listEvents({ limit: 10 })
    assert.equal(event.payload.kind, 'http-item')
    assert.equal(event.payload.title, '公告')
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
