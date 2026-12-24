// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 出站 webhook：地址分级、URL 校验、发送与错误码。全部注入 fetch/DNS，不访问真实网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { isBlockedAddress, assertPublicUrl, sendWebhook } from '../lib/personal-agent/outbound-webhook.js'

const publicResolver = async () => [{ address: '93.184.216.34' }]

test('地址分级：私网/保留/链路本地与映射地址被拒，公网放行', () => {
  const blocked = [
    '127.0.0.1',
    '10.1.2.3',
    '192.168.1.1',
    '172.16.0.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    '::ffff:127.0.0.1',
  ]
  for (const address of blocked) assert.equal(isBlockedAddress(address), true, address)
  for (const address of ['8.8.8.8', '1.1.1.1', '2001:4860:4860::8888']) {
    assert.equal(isBlockedAddress(address), false, address)
  }
  // 不是 IP 的字符串按不可信处理。
  assert.equal(isBlockedAddress('example.com'), true)
})

test('URL 校验：必须 https、无内嵌凭据、解析地址全为公网', async () => {
  await assert.rejects(assertPublicUrl('not a url'), /invalid-webhook-url/)
  await assert.rejects(assertPublicUrl('http://example.com'), /webhook-requires-https/)
  await assert.rejects(assertPublicUrl('https://user:pass@example.com'), /webhook-url-credentials/)
  await assert.rejects(assertPublicUrl('https://localhost/hook'), /blocked-webhook-address/)
  await assert.rejects(
    assertPublicUrl('https://example.com', { resolveHost: async () => [{ address: '10.0.0.1' }] }),
    /blocked-webhook-address/,
  )
  const ok = await assertPublicUrl('https://example.com/hook', { resolveHost: publicResolver })
  assert.equal(ok.hostname, 'example.com')
  // 字面量公网 IP 不做 DNS 解析。
  const literal = await assertPublicUrl('https://8.8.8.8/hook', {
    resolveHost: async () => {
      throw new Error('should not resolve')
    },
  })
  assert.equal(literal.hostname, '8.8.8.8')
})

test('发送：POST JSON、不跟随重定向、响应体截断', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 200, text: async () => 'x'.repeat(3000) }
  }
  const result = await sendWebhook({
    url: 'https://example.com/hook',
    body: { a: 1 },
    fetchImpl,
    resolveHost: publicResolver,
  })
  assert.equal(result.status, 200)
  assert.equal(result.body.length, 2000)
  assert.equal(calls[0].options.method, 'POST')
  assert.equal(calls[0].options.redirect, 'error')
  assert.equal(calls[0].options.body, '{"a":1}')
  assert.equal(calls[0].options.headers['content-type'], 'application/json')
  assert.equal(calls[0].options.headers['idempotency-key'], undefined)
})

test('发送失败：HTTP 错误与网络错误带错误码', async () => {
  await assert.rejects(
    sendWebhook({
      url: 'https://example.com',
      fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }),
      resolveHost: publicResolver,
    }),
    (error) => error.code === 'webhook-http-error',
  )
  await assert.rejects(
    sendWebhook({
      url: 'https://example.com',
      fetchImpl: async () => {
        throw new Error('offline')
      },
      resolveHost: publicResolver,
    }),
    (error) => error.code === 'webhook-request-failed',
  )
})

test('幂等键以 idempotency-key 头发出，便于接收方去重', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    return { ok: true, status: 202, text: async () => 'accepted' }
  }
  await sendWebhook({
    url: 'https://example.com/hook',
    body: '{"x":1}',
    idempotencyKey: 'rule-1:event-9',
    fetchImpl,
    resolveHost: publicResolver,
  })
  assert.equal(calls[0].options.headers['idempotency-key'], 'rule-1:event-9')
})
