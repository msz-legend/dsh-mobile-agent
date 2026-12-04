// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// 控制台三条 loopback 路由的契约测试：状态聚合、规则 upsert、规则删除。
// 用假 req/res 直接调 registerRoutes 返回的 handler，不启动 HTTP 服务。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { registerRoutes, ROUTE_BASE } from '../lib/routes.js'
import { createPersonalAgent } from '../lib/personal-agent.js'

const RULE = {
  id: 'alarm-to-note',
  enabled: true,
  mode: 'shadow',
  trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
  conditions: { screenState: 'on', hasContent: true },
  action: { type: 'plan', steps: [{ cap: 'launch_app', args: { packageName: 'com.coloros.note' } }] },
  cooldownMs: 60_000,
}

function fakeCtx() {
  return { webServer: { register: () => () => {} } }
}

function fakeRes() {
  const out = { status: 0, body: '' }
  return {
    out,
    res: {
      writeHead(status) {
        out.status = status
      },
      end(chunk) {
        out.body += chunk === undefined ? '' : String(chunk)
      },
      setHeader() {},
    },
  }
}

function fakeReq({ url, method = 'GET', body, remote = '127.0.0.1', headers = {} } = {}) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(body)])
  stream.url = url
  stream.method = method
  stream.headers = headers
  stream.socket = { remoteAddress: remote }
  return stream
}

async function call(handler, options) {
  const { out, res } = fakeRes()
  await handler(fakeReq(options), res)
  return { status: out.status, json: JSON.parse(out.body || 'null') }
}

test('personal-agent state route exposes rules, decisions and content allowlist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dmb-pa-routes-'))
  try {
    const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), log: () => {} })
    const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

    const empty = await call(handler, { url: `${ROUTE_BASE}/personal-agent/state.json` })
    assert.equal(empty.status, 200)
    assert.equal(empty.json.ok, true)
    assert.deepEqual(empty.json.rules, [])
    assert.deepEqual(empty.json.decisions, [])
    assert.ok(Array.isArray(empty.json.whitelist))
    assert.ok(empty.json.whitelist.includes('com.coloros.alarmclock'))
    assert.equal(empty.json.skills.available, false)

    const created = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/rules`,
      method: 'POST',
      body: JSON.stringify({ rule: RULE }),
    })
    assert.equal(created.status, 200)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.rule.id, 'alarm-to-note')

    const after = await call(handler, { url: `${ROUTE_BASE}/personal-agent/state.json` })
    assert.equal(after.json.rules.length, 1)
    assert.equal(after.json.rules[0].mode, 'shadow')

    const removed = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/rules/delete`,
      method: 'POST',
      body: JSON.stringify({ id: 'alarm-to-note' }),
    })
    assert.equal(removed.json.ok, true)
    assert.equal(removed.json.removed, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('personal-agent routes reject non-loopback callers and C3 rules', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dmb-pa-routes-'))
  try {
    const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), log: () => {} })
    const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

    const remote = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/state.json`,
      remote: '192.168.0.50',
    })
    assert.equal(remote.status, 403)

    const forwarded = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/state.json`,
      headers: { 'x-dmb-forwarded-for': '203.0.113.9' },
    })
    assert.equal(forwarded.status, 403)

    const c3 = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/rules`,
      method: 'POST',
      body: JSON.stringify({
        rule: { ...RULE, id: 'call-someone', action: { type: 'plan', steps: [{ cap: 'make_call', args: {} }] } },
      }),
    })
    assert.equal(c3.json.ok, false)
    assert.match(String(c3.json.error), /blocked-cap/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
