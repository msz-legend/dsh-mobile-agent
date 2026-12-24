// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// 控制台三条 loopback 路由的契约测试：状态聚合、规则 upsert、规则删除。
// 用假 req/res 直接调 registerRoutes 返回的 handler，不启动 HTTP 服务。

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { adminPage } from '../lib/personal-agent/admin-page.js'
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
  const out = { status: 0, body: '', headers: {} }
  return {
    out,
    res: {
      writeHead(status, headers = {}) {
        out.status = status
        out.headers = headers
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

async function callRaw(handler, options) {
  const { out, res } = fakeRes()
  await handler(fakeReq(options), res)
  return out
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

test('webhook route: loopback only, forwards raw body and headers, maps failures', async () => {
  const seen = []
  const agent = {
    receiveWebhook: async (raw, headers) => {
      seen.push({ raw, headers })
      if (raw === 'disabled') return { ok: false, error: 'webhook-disabled' }
      if (raw === 'forged') return { ok: false, error: 'bad-signature' }
      return { ok: true, accepted: true, decisions: [] }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/webhook`

  const accepted = await call(handler, { url, method: 'POST', body: '{"a":1}', headers: { 'x-webhook-signature': 'sig' } })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.json.ok, true)
  // 签名覆盖原文，路由必须透传未解析的 body 与头部。
  assert.equal(seen[0].raw, '{"a":1}')
  assert.equal(seen[0].headers['x-webhook-signature'], 'sig')

  assert.equal((await call(handler, { url, method: 'POST', body: 'disabled' })).status, 404)
  assert.equal((await call(handler, { url, method: 'POST', body: 'forged' })).status, 401)
  assert.equal((await call(handler, { url, method: 'POST', body: 'x', remote: '10.0.0.2' })).status, 403)
})

test('memory write route: loopback only, agent 校验结果决定状态码', async () => {
  const seen = []
  const agent = {
    setMemory: (input) => {
      seen.push(input)
      return input.key === 'bad' ? { ok: false, error: 'invalid-memory-key' } : { ok: true, key: input.key }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/memory`

  const ok = await call(handler, {
    url,
    method: 'POST',
    body: JSON.stringify({ key: 'nickname', value: '小明', sensitivity: 'content', confidence: 0.8, expiresAt: 123 }),
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.deepEqual(seen[0], { key: 'nickname', value: '小明', sensitivity: 'content', confidence: 0.8, expiresAt: 123, source: 'manual' })

  const bad = await call(handler, { url, method: 'POST', body: JSON.stringify({ key: 'bad', value: 'x' }) })
  assert.equal(bad.status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})

test('rule toggle route: loopback only, passes ruleId and enabled', async () => {
  const seen = []
  const agent = {
    setRuleEnabled: async (ruleId, enabled) => {
      seen.push([ruleId, enabled])
      return ruleId === 'missing' ? { ok: false, error: 'rule-not-found' } : { ok: true, rule: { id: ruleId, enabled } }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/rules/toggle`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ ruleId: 'r1', enabled: true }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  assert.deepEqual(seen[0], ['r1', true])

  const missing = await call(handler, { url, method: 'POST', body: JSON.stringify({ ruleId: 'missing' }) })
  assert.equal(missing.json.error, 'rule-not-found')
  assert.equal((await call(handler, { url, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})

test('approvals route: loopback only, forwards status and limit', async () => {
  const seen = []
  const agent = {
    listApprovals: (options) => {
      seen.push(options)
      return [{ id: 1, status: 'pending', action: 'tap' }]
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/approvals.json?status=pending&limit=5`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.approvals, [{ id: 1, status: 'pending', action: 'tap' }])
  assert.deepEqual(seen[0], { status: 'pending', limit: 5 })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('metrics route: loopback only, returns aggregate', async () => {
  const agent = { metrics: () => ({ runs: 2, successRate: 1 }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/metrics.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.metrics, { runs: 2, successRate: 1 })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('dead-letter routes: loopback only, list and replay', async () => {
  const replayed = []
  const agent = {
    listJobs: (options) => {
      assert.equal(options.status, 'dead')
      return [{ id: 7, status: 'dead' }]
    },
    replayJob: (id) => {
      replayed.push(id)
      return id === 7
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const listed = await call(handler, { url: `${ROUTE_BASE}/personal-agent/dead-letters.json?limit=5`, method: 'GET' })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json.jobs, [{ id: 7, status: 'dead' }])

  const ok = await call(handler, { url: `${ROUTE_BASE}/personal-agent/dead-letters/replay`, method: 'POST', body: JSON.stringify({ id: 7 }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, id: 7, replayed: true })

  const bad = await call(handler, { url: `${ROUTE_BASE}/personal-agent/dead-letters/replay`, method: 'POST', body: JSON.stringify({ id: 'x' }) })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'id-must-be-positive-integer')

  const remote = await call(handler, { url: `${ROUTE_BASE}/personal-agent/dead-letters.json`, method: 'GET', remote: '10.0.0.2' })
  assert.equal(remote.status, 403)
})

test('memory changes route: loopback only, forwards filters', async () => {
  const seen = []
  const agent = {
    listMemoryChanges: (options) => {
      seen.push(options)
      return [{ seq: 1, op: 'set', key: 'k' }]
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/memory-changes.json?key=k&limit=5`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.changes, [{ seq: 1, op: 'set', key: 'k' }])
  assert.deepEqual(seen[0], { limit: 5, key: 'k' })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('memory export/clear routes: loopback only, clear requires confirm', async () => {
  let cleared = 0
  const agent = {
    exportMemory: () => ({ profile: [{ key: 'k' }], episodes: [] }),
    clearMemory: () => {
      cleared += 1
      return { ok: true, profile: 1, episodes: 0 }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const exported = await call(handler, { url: `${ROUTE_BASE}/personal-agent/memory/export.json`, method: 'GET' })
  assert.equal(exported.status, 200)
  assert.deepEqual(exported.json.memory.profile, [{ key: 'k' }])

  const missingConfirm = await call(handler, { url: `${ROUTE_BASE}/personal-agent/memory/clear`, method: 'POST', body: '{}' })
  assert.equal(missingConfirm.status, 400)
  assert.equal(missingConfirm.json.error, 'confirm-required')
  assert.equal(cleared, 0)

  const clearedRes = await call(handler, { url: `${ROUTE_BASE}/personal-agent/memory/clear`, method: 'POST', body: JSON.stringify({ confirm: true }) })
  assert.equal(clearedRes.status, 200)
  assert.equal(clearedRes.json.ok, true)
  assert.equal(cleared, 1)

  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/memory/export.json`, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('run detail route: loopback only, 404 for unknown run', async () => {
  const agent = {
    getRun: (runId) => (runId === 'run-1' ? { runId: 'run-1', status: 'succeeded' } : null),
    listRunSteps: () => [{ seq: 1, kind: 'model_call' }],
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const ok = await call(handler, { url: `${ROUTE_BASE}/personal-agent/runs/run-1.json`, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.run.status, 'succeeded')
  assert.equal(ok.json.steps.length, 1)

  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/runs/nope.json`, method: 'GET' })).status, 404)
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/runs/run-1.json`, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('context route: loopback only, returns snapshot', async () => {
  const agent = { contextSnapshot: () => ({ at: 1, screen: { type: 'screen_state' } }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/context.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.context.screen, { type: 'screen_state' })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('rules list route: loopback only, returns rules', async () => {
  const agent = { listRules: async () => [{ id: 'r1', enabled: true }] }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/rules.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.rules, [{ id: 'r1', enabled: true }])

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)

  const { handler: bare } = registerRoutes(fakeCtx(), { log: () => {} })
  const unavailable = await call(bare, { url, method: 'GET' })
  assert.equal(unavailable.status, 200)
  assert.equal(unavailable.json.error, 'personal-agent-unavailable')
})

test('decisions route: loopback only, forwards ruleId and limit', async () => {
  const seen = []
  const agent = {
    listDecisions: (options) => {
      seen.push(options)
      return [{ ruleId: 'r1', outcome: 'throttled' }]
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/decisions.json?ruleId=r1&limit=5`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.decisions.length, 1)
  assert.deepEqual(seen[0], { ruleId: 'r1', outcome: null, since: null, limit: 5 })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('rules preview route: loopback only, forwards rule and event', async () => {
  const seen = []
  const agent = {
    previewRule: async (rule, event) => {
      seen.push({ rule, event })
      return { ok: true, matched: true, allowed: true }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/rules/preview`
  const body = JSON.stringify({ rule: { id: 'r1' }, event: { event: 'notification_posted' } })

  const ok = await call(handler, { url, method: 'POST', body })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.matched, true)
  assert.deepEqual(seen[0], { rule: { id: 'r1' }, event: { event: 'notification_posted' } })

  assert.equal((await call(handler, { url, method: 'POST', body, remote: '10.0.0.2' })).status, 403)
})

test('jobs cancel route: loopback only, returns facade result', async () => {
  const seen = []
  const agent = {
    cancelJob: (id) => {
      seen.push(id)
      return { ok: true, aborted: false, status: 'cancelled' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/jobs/cancel`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: '7' }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, aborted: false, status: 'cancelled' })
  assert.deepEqual(seen, ['7'])

  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ id: '7' }), remote: '10.0.0.2' })).status, 403)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({}) })).status, 400)
})

test('health route: loopback only, returns facade summary', async () => {
  const agent = { health: () => ({ ok: true, killSwitch: false, queuedJobs: 2 }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/health.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.health, { ok: true, killSwitch: false, queuedJobs: 2 })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('feedback route: loopback only, 400 on invalid verdict', async () => {
  const agent = { feedback: (body) => (body?.verdict === 'useful' ? { ok: true, episode: { id: 'ep-1' } } : { ok: false, error: 'invalid-verdict' }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/feedback`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ verdict: 'useful' }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.episode.id, 'ep-1')
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ verdict: 'bogus' }) })).status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ verdict: 'useful' }), remote: '10.0.0.2' })).status, 403)
})

test('feedback drafts routes: list and apply are loopback only', async () => {
  const agent = {
    listFeedbackDrafts: (options) => [{ id: 'd1', status: options.status }],
    applyFeedbackDraft: (id) => (id === 'd1' ? { ok: true, rule: { id: 'r-1' } } : { ok: false, error: 'draft-not-found' }),
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const listUrl = `${ROUTE_BASE}/personal-agent/feedback/drafts.json?status=pending`
  const applyUrl = `${ROUTE_BASE}/personal-agent/feedback/drafts/apply`

  const listed = await call(handler, { url: listUrl, method: 'GET' })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json.drafts, [{ id: 'd1', status: 'pending' }])
  assert.equal((await call(handler, { url: listUrl, method: 'GET', remote: '10.0.0.2' })).status, 403)
  assert.equal((await call(handler, { url: applyUrl, method: 'POST', body: JSON.stringify({}) })).status, 400)
  const applied = await call(handler, { url: applyUrl, method: 'POST', body: JSON.stringify({ id: 'd1' }) })
  assert.equal(applied.status, 200)
  assert.equal(applied.json.rule.id, 'r-1')
  assert.equal((await call(handler, { url: applyUrl, method: 'POST', body: JSON.stringify({ id: 'missing' }) })).status, 404)
  assert.equal((await call(handler, { url: applyUrl, method: 'POST', body: JSON.stringify({ id: 'd1' }), remote: '10.0.0.2' })).status, 403)
})

test('connectors route: loopback only, exposes declared capabilities', async () => {
  const agent = { listConnectors: () => [{ id: 'http-read', capabilities: ['read'], scopes: ['http:get'], risk: 'read' }] }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/connectors.json`
  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.connectors, [{ id: 'http-read', capabilities: ['read'], scopes: ['http:get'], risk: 'read' }])
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('events route: loopback only, forwards since and limit', async () => {
  const seen = []
  const agent = {
    listEvents: (options) => {
      seen.push(options)
      return [{ sourceId: 'local', eventId: 'e1' }]
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/events.json?since=123&limit=5&type=notification_posted`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.events[0].eventId, 'e1')
  assert.deepEqual(seen[0], { since: 123, type: 'notification_posted', limit: 5 })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('rules export/import routes: loopback only and error passthrough', async () => {
  const imported = []
  const agent = {
    exportRules: () => [{ id: 'r1' }],
    importRules: async (rules) => {
      imported.push(rules)
      return rules.length === 1 ? { ok: true, imported: 1 } : { ok: false, error: 'invalid-rules' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const exported = await call(handler, { url: `${ROUTE_BASE}/personal-agent/rules/export.json`, method: 'GET' })
  assert.equal(exported.status, 200)
  assert.deepEqual(exported.json.rules, [{ id: 'r1' }])

  const ok = await call(handler, { url: `${ROUTE_BASE}/personal-agent/rules/import`, method: 'POST', body: JSON.stringify({ rules: [{ id: 'r1' }] }) })
  assert.equal(ok.json.ok, true)
  const bad = await call(handler, { url: `${ROUTE_BASE}/personal-agent/rules/import`, method: 'POST', body: JSON.stringify({ rules: [] }) })
  assert.equal(bad.json.error, 'invalid-rules')
  assert.deepEqual(imported, [[{ id: 'r1' }], []])

  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/rules/export.json`, method: 'GET', remote: '10.0.0.2' })).status, 403)
})


test('inbox route: loopback only, forwards status and limit, marks read', async () => {
  const seen = []
  const agent = {
    listInbox: (options) => {
      seen.push(options)
      return [{ id: 2, kind: 'result' }]
    },
    markInboxRead: (id) => id === 2,
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/inbox.json?status=unread&limit=5`

  const list = await call(handler, { url, method: 'GET' })
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.items, [{ id: 2, kind: 'result' }])
  assert.deepEqual(seen[0], { status: 'unread', q: null, limit: 5 })

  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)

  const read = await call(handler, {
    url: `${ROUTE_BASE}/personal-agent/inbox/read`,
    method: 'POST',
    body: JSON.stringify({ id: 2 }),
  })
  assert.equal(read.status, 200)
  assert.equal(read.json.updated, true)

  const bad = await call(handler, {
    url: `${ROUTE_BASE}/personal-agent/inbox/read`,
    method: 'POST',
    body: JSON.stringify({ id: 0 }),
  })
  assert.equal(bad.status, 400)
})

test('inbox dismiss route: loopback only, deletes by id', async () => {
  const agent = { dismissInboxItem: (id) => id === 3 }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/inbox/dismiss`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 3 }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.deleted, true)

  const bad = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: -1 }) })
  assert.equal(bad.status, 400)

  const remote = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 3 }), remote: '10.0.0.2' })
  assert.equal(remote.status, 403)
})

test('mcp route: loopback only, returns hub status', async () => {
  const agent = { mcpStatus: () => ({ servers: [{ id: 'demo', connected: true, tools: ['echo'] }], tools: ['mcp:demo:echo'] }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/mcp.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.mcp.tools, ['mcp:demo:echo'])
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('diagnostics route: loopback only', async () => {
  const agent = { diagnostics: () => ({ version: 2, runs: [] }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/diagnostics.json`
  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.diagnostics, { version: 2, runs: [] })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('run retry route: loopback only and maps errors', async () => {
  const seen = []
  const agent = {
    retryRun: (runId, options) => {
      seen.push([runId, options])
      return runId === 'run-1' ? { ok: true, jobId: 7 } : { ok: false, error: 'run-not-found' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/runs/retry`

  assert.equal((await call(handler, { url, method: 'POST', body: '{}' })).status, 400)
  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'run-1', force: true }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.jobId, 7)
  assert.deepEqual(seen.at(-1), ['run-1', { force: true }])
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'nope' }) })).status, 404)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'run-1' }), remote: '10.0.0.2' })).status, 403)
})

test('memory episode delete route: loopback only', async () => {
  const agent = { deleteEpisode: (id) => id === 'ep-1' }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/memory/episode/delete`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 'ep-1' }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.removed, true)
  const missing = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 'nope' }) })
  assert.equal(missing.json.removed, false)
  assert.equal((await call(handler, { url, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})

test('rule validate route: loopback only, returns normalized rule or error', async () => {
  const agent = {
    validateRuleInput: (rule) => (rule?.trigger?.event === 'notification_posted' ? { ok: true, rule: { ...rule, version: 2 } } : { ok: false, error: 'invalid-trigger-event' }),
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/rules/validate`

  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ rule: { trigger: { event: 'notification_posted' } } }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.rule.version, 2)
  const bad = await call(handler, { url, method: 'POST', body: JSON.stringify({ rule: { trigger: { event: 'nope' } } }) })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'invalid-trigger-event')
  assert.equal((await call(handler, { url, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})

test('admin page route: loopback only HTML', async () => {
  const { handler } = registerRoutes(fakeCtx(), { log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/`
  const ok = await callRaw(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.match(ok.headers['content-type'], /text\/html/)
  assert.match(ok.body, /Personal Agent 管理台/)
  assert.match(ok.body, /\/health\.json/)
  assert.match(ok.body, /\/kill-switch/)
  assert.match(ok.body, /\/memory\.json/)
  assert.match(ok.body, /\/skills\.json/)
  assert.equal((await callRaw(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('admin page inline script compiles and declares a CSP', () => {
  const page = adminPage()
  const script = /<script>([\s\S]*?)<\/script>/.exec(page)?.[1]
  assert.ok(script, 'inline script present')
  assert.doesNotThrow(() => new Function(script))
  assert.match(page, /content-security-policy/)
  assert.match(page, /connect-src 'self'/)
  assert.match(page, /id="rule-json"/)
  assert.match(page, /data-run-detail/)
  assert.match(page, /id="run-cancel"/)
  assert.match(page, /data-feedback/)
  assert.match(page, /'\/feedback\/drafts\/apply'/)
  assert.match(page, /id="drafts"/)
  assert.match(page, /id="connectors"/)
  assert.match(page, /'\/connectors\.json'/)
  assert.match(page, /id="timeline"/)
  assert.match(page, /'\/decisions\.json\?'/)
  assert.match(page, /id="memory-save"/)
  assert.match(page, /'\/memory'/)
  assert.match(page, /'\/runs\/cancel'/)
  assert.match(page, /\/runs\//)
  assert.match(page, /renderRunDetail/)
  assert.match(page, /'\/rules\/validate'/)
  assert.match(page, /'\/rules\/delete'/)
  assert.match(page, /'\/dead-letters\/replay'/)
  assert.match(page, /\/events\.json/)
  assert.match(page, /id="rule-event"/)
  assert.match(page, /'\/rules\/preview'/)
  assert.match(page, /id="decisions"/)
  assert.match(page, /id="metrics"/)
  assert.match(page, /'\/metrics\.json'/)
})

test('approvals cancel route: loopback only, validates id and maps failures', async () => {
  const calls = []
  const agent = {
    cancelApproval: (id) => {
      calls.push(id)
      return id === 1 ? { ok: true, aborted: false } : { ok: false, error: 'approval-not-found' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/approvals/cancel`

  assert.equal((await call(handler, { url, method: 'POST', body: '{}' })).status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 'x' }) })).status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 2 }) })).status, 404)
  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 1 }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, aborted: false })
  assert.deepEqual(calls, [2, 1])
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ id: 1 }), remote: '10.0.0.2' })).status, 403)
})

test('events export route: loopback only, caps limit and returns chronological order', async () => {
  const seen = []
  const agent = {
    listEvents: (options) => {
      seen.push(options)
      return [
        { eventId: 'e2', receivedAt: 2 },
        { eventId: 'e1', receivedAt: 1 },
      ]
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/events/export.json?since=10&type=webhook&limit=99999`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json.events.map((item) => item.eventId), ['e1', 'e2'])
  assert.equal(typeof ok.json.exportedAt, 'number')
  assert.deepEqual(seen[0], { since: 10, type: 'webhook', limit: 2000 })

  await call(handler, { url: `${ROUTE_BASE}/personal-agent/events/export.json`, method: 'GET' })
  assert.deepEqual(seen[1], { since: undefined, type: undefined, limit: 500 })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('memory episode create route: loopback only, forwards fields', async () => {
  const seen = []
  const agent = {
    addEpisode: (input) => {
      seen.push(input)
      return input.summary === 'bad' ? { ok: false, error: 'invalid-episode-summary' } : { ok: true, id: 'ep-2' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/memory/episode`

  assert.equal((await call(handler, { url, method: 'POST', body: '{}' })).status, 400)
  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ summary: '下午三点开会', detail: '会议室 A', source: 'manual', ttlMs: 60000 }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, id: 'ep-2' })
  assert.deepEqual(seen.at(-1), { summary: '下午三点开会', detail: '会议室 A', source: 'manual', ttlMs: 60000 })
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ summary: 'bad' }) })).status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ summary: 'x' }), remote: '10.0.0.2' })).status, 403)
})

test('长结果附件路由：仅本机、只接受安全文件名、缺失 404', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-artifacts-'))
  await writeFile(join(dir, 'run-1.md'), '# 结果\n正文内容', 'utf8')
  await writeFile(join(dir, 'secret.txt'), 's', 'utf8')
  try {
    const { handler } = registerRoutes(fakeCtx(), { personalAgentArtifactsDir: dir, log: () => {} })
    const url = `${ROUTE_BASE}/personal-agent/artifacts/run-1.md`
    const ok = await callRaw(handler, { url, method: 'GET' })
    assert.equal(ok.status, 200)
    assert.match(ok.body, /正文内容/)
    assert.equal((await callRaw(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
    // 编码后的 ../ 也会被文件名白名单挡下；非 .md 一律拒绝。
    assert.equal((await callRaw(handler, { url: `${ROUTE_BASE}/personal-agent/artifacts/..%2Fsecret.txt`, method: 'GET' })).status, 400)
    assert.equal((await callRaw(handler, { url: `${ROUTE_BASE}/personal-agent/artifacts/secret.txt`, method: 'GET' })).status, 400)
    assert.equal((await callRaw(handler, { url: `${ROUTE_BASE}/personal-agent/artifacts/missing.md`, method: 'GET' })).status, 404)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('按运行取消路由：仅本机，错误映射 404/409', async () => {
  const seen = []
  const agent = {
    cancelRun: (runId) => {
      seen.push(runId)
      if (runId === 'missing') return { ok: false, error: 'run-not-found' }
      if (runId === 'busy') return { ok: false, error: 'job-not-cancellable' }
      return { ok: true, runId, jobId: 'job-1', aborted: true, status: 'cancelled' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/runs/cancel`

  assert.equal((await call(handler, { url, method: 'POST', body: '{}' })).status, 400)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'missing' }) })).status, 404)
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'busy' }) })).status, 409)
  const ok = await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'run-1' }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.jobId, 'job-1')
  assert.equal((await call(handler, { url, method: 'POST', body: JSON.stringify({ runId: 'run-1' }), remote: '10.0.0.2' })).status, 403)
  assert.deepEqual(seen, ['missing', 'busy', 'run-1'])
})

test('config route: loopback only, returns sanitized config', async () => {
  const agent = { config: () => ({ dailyTokenBudget: 1000, webhookEnabled: true }) }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/config.json`

  const ok = await call(handler, { url, method: 'GET' })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, config: { dailyTokenBudget: 1000, webhookEnabled: true } })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('admin page shows effective config', () => {
  const page = adminPage()
  assert.match(page, /'\/config\.json'/)
  assert.match(page, /dailyRunBudget/)
  assert.match(page, /'\/event-sources\.json'/)
  assert.match(page, /'\/costs\.json'/)
  assert.match(page, /权限与健康自检/)
})

test('event sources route: loopback only, exposes source permissions', async () => {
  const sources = [{ id: 'webhook', kind: 'webhook', requiredScopes: ['hmac'], enabled: true }]
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: { listEventSources: () => sources }, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/event-sources.json`
  const ok = await call(handler, { url, method: 'GET' })
  assert.deepEqual(ok.json, { ok: true, sources })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('costs route: loopback only, reports pricing state', async () => {
  const costs = { pricingConfigured: true, totalUsd: 0.006, pricedRuns: 1, unpricedRuns: 0, byModel: [], byRule: [] }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: { costs: () => costs }, log: () => {} })
  const url = `${ROUTE_BASE}/personal-agent/costs.json`
  const ok = await call(handler, { url, method: 'GET' })
  assert.deepEqual(ok.json, { ok: true, costs })
  assert.equal((await call(handler, { url, method: 'GET', remote: '10.0.0.2' })).status, 403)
})

test('rule revision routes: loopback only, list and rollback', async () => {
  const revisions = [{ version: 2, rule: { id: 'rule-1', name: '旧版' }, at: 1000 }]
  const seen = []
  const agent = {
    listRuleRevisions: (ruleId) => (ruleId === 'rule-1' ? revisions : []),
    rollbackRule: async (ruleId, version) => {
      seen.push([ruleId, version])
      return version === 2 ? { ok: true, rule: revisions[0].rule } : { ok: false, error: 'revision-not-found' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const listUrl = `${ROUTE_BASE}/personal-agent/rules/revisions?ruleId=rule-1`
  const rollbackUrl = `${ROUTE_BASE}/personal-agent/rules/rollback`

  const listed = await call(handler, { url: listUrl, method: 'GET' })
  assert.deepEqual(listed.json, { ok: true, revisions })
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/rules/revisions`, method: 'GET' })).status, 400)
  assert.equal((await call(handler, { url: listUrl, method: 'GET', remote: '10.0.0.2' })).status, 403)
  const invalid = await call(handler, { url: rollbackUrl, method: 'POST', body: JSON.stringify({ ruleId: 'rule-1' }) })
  assert.equal(invalid.status, 400)
  const ok = await call(handler, { url: rollbackUrl, method: 'POST', body: JSON.stringify({ ruleId: 'rule-1', version: 2 }) })
  assert.equal(ok.status, 200)
  assert.deepEqual(seen, [['rule-1', 2]])
  const missing = await call(handler, { url: rollbackUrl, method: 'POST', body: JSON.stringify({ ruleId: 'rule-1', version: 9 }) })
  assert.equal(missing.status, 404)
  assert.equal((await call(handler, { url: rollbackUrl, method: 'POST', body: JSON.stringify({ ruleId: 'rule-1', version: 2 }), remote: '10.0.0.2' })).status, 403)
})

test('automation grants routes: loopback only, list and revoke', async () => {
  const grants = [{ id: 1, ruleId: 'rule-1', action: 'tap', argsDigest: 'abcd' }]
  const seen = []
  const agent = {
    listAutomationGrants: () => grants,
    revokeAutomationGrant: (id) => {
      seen.push(id)
      return id === 1
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })
  const listUrl = `${ROUTE_BASE}/personal-agent/automation-grants.json`
  const revokeUrl = `${ROUTE_BASE}/personal-agent/automation-grants/revoke`

  const listed = await call(handler, { url: listUrl, method: 'GET' })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.json, { ok: true, grants })
  const ok = await call(handler, { url: revokeUrl, method: 'POST', body: JSON.stringify({ id: 1 }) })
  assert.equal(ok.status, 200)
  assert.equal(ok.json.ok, true)
  const missing = await call(handler, { url: revokeUrl, method: 'POST', body: JSON.stringify({ id: 99 }) })
  assert.equal(missing.status, 404)
  assert.deepEqual(seen, [1, 99])
  assert.equal((await call(handler, { url: listUrl, method: 'GET', remote: '10.0.0.2' })).status, 403)
  assert.equal((await call(handler, { url: revokeUrl, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})
