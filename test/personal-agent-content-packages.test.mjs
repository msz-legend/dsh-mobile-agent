// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 动态通知正文白名单：settings 解析、信封第二道过滤、门面应用与审计、
 * loopback 端点的授权卡契约（拒绝不改配置、通过才应用并推配置帧）。
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { contentPackagesFromSetting, normalizeDeviceEvent, PACKAGE_RE } from '../lib/personal-agent/event-envelope.js'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'
import { registerRoutes, ROUTE_BASE } from '../lib/routes.js'

test('contentPackagesFromSetting 解析合法 JSON 并拒绝非法输入', () => {
  const valid = contentPackagesFromSetting(JSON.stringify(['com.taobao.idlefish', 'com.coloros.alarmclock']))
  assert.ok(valid instanceof Set)
  assert.equal(valid.size, 2)
  assert.equal(contentPackagesFromSetting('not-json'), null)
  assert.equal(contentPackagesFromSetting(JSON.stringify('str')), null)
  assert.equal(contentPackagesFromSetting(JSON.stringify([])), null)
  assert.equal(contentPackagesFromSetting(JSON.stringify(['bad name'])), null)
  assert.equal(contentPackagesFromSetting(JSON.stringify([42])), null)
  assert.equal(contentPackagesFromSetting(''), null)
  assert.equal(contentPackagesFromSetting(undefined), null)
})

test('normalizeDeviceEvent 按注入的动态白名单保留或剥离正文', () => {
  const pkg = 'com.taobao.idlefish'
  const raw = { event: 'notification_posted', payload: { packageName: pkg, state: 'posted', title: '消息', text: '正文内容', titleHash: 'a'.repeat(16) } }
  const dynamic = new Set(['com.coloros.alarmclock', pkg])
  const kept = normalizeDeviceEvent(raw, { contentPackages: dynamic })
  assert.equal(kept.payload.title, '消息')
  assert.equal(kept.payload.text, '正文内容')
  const stripped = normalizeDeviceEvent(raw, {})
  assert.equal(stripped.payload.title, undefined)
  assert.equal(stripped.payload.text, undefined)
  assert.equal(stripped.payload.packageName, pkg)
})

async function withFacade(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-content-pkg-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore, notify: async () => {} })
  try {
    await run({ agent, eventStore })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('门面：applyContentPackages 应用、保护包、非法包与审计', async () => {
  await withFacade(async ({ agent, eventStore }) => {
    assert.equal(agent.listContentPackages().source, 'default')
    const added = agent.applyContentPackages({ packages: ['com.taobao.idlefish', 'com.coloros.alarmclock'], actor: 'test' })
    assert.equal(added.ok, true)
    assert.deepEqual(added.added, ['com.taobao.idlefish'])
    assert.deepEqual(added.removed, [])
    // 保底包强制保留。
    assert.ok(added.packages.includes('com.dsh.mobilebridge'))
    assert.equal(agent.listContentPackages().source, 'settings')

    const removed = agent.applyContentPackages({ packages: ['com.coloros.alarmclock'], actor: 'test' })
    assert.equal(removed.ok, true)
    assert.deepEqual(removed.removed, ['com.taobao.idlefish'])
    assert.ok(removed.packages.includes('com.dsh.mobilebridge'))

    assert.equal(agent.applyContentPackages({ packages: ['not a package'] }).ok, false)
    assert.equal(agent.applyContentPackages({ packages: [] }).ok, false)
    assert.equal(agent.applyContentPackages({ packages: 'str' }).ok, false)

    const audit = agent.listAudit({ limit: 20 }).filter((entry) => entry.action === 'update-content-packages')
    assert.equal(audit.length, 2)
    assert.deepEqual(audit.map((entry) => entry.decision), ['allowed', 'allowed'])
    assert.equal(agent.verifyAudit().ok, true)
    // settings 表确实持久化了最后一次应用的值。
    assert.equal(eventStore.getSetting('notification_content_packages'), JSON.stringify(['com.coloros.alarmclock', 'com.dsh.mobilebridge']))
  })
})

test('门面：handle 使用动态白名单，加入后正文保留', async () => {
  await withFacade(async ({ agent }) => {
    const pkg = 'com.taobao.idlefish'
    const raw = { event: 'notification_posted', payload: { packageName: pkg, state: 'posted', title: '提醒', text: '去收货', titleHash: 'b'.repeat(16) } }
    const before = await agent.handle({ ...raw, sourceId: 'dev1' })
    assert.equal(before.event.payload.title, undefined)
    assert.equal(before.event.payload.text, undefined)

    const applied = agent.applyContentPackages({ packages: [pkg, 'com.coloros.alarmclock'], actor: 'test' })
    assert.equal(applied.ok, true)
    const after = await agent.handle({ ...raw, sourceId: 'dev1', payload: { ...raw.payload, titleHash: 'c'.repeat(16) } })
    assert.equal(after.event.payload.title, '提醒')
    assert.equal(after.event.payload.text, '去收货')
  })
})

// ---- 路由层 ----

function fakeRes() {
  const out = { status: 0, body: '', headers: {} }
  return {
    out,
    res: {
      writeHead(status, headers = {}) { out.status = status; out.headers = headers },
      end(chunk) { out.body += chunk === undefined ? '' : String(chunk) },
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

function fakeBridge(outcome) {
  return {
    requestDeviceApproval: async () => outcome,
    requests: [],
  }
}

function fakeControlPlane() {
  const frames = []
  return {
    frames,
    onlineDeviceIds: () => ['dev1'],
    sendFrame: (deviceId, frame) => { frames.push({ deviceId, frame }); return true },
  }
}

async function withRoutes(run, { bridgeOutcome = 'allowed-once' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-content-pkg-routes-'))
  const eventStore = createEventStore({ filePath: join(dir, 'events.sqlite') })
  const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore, notify: async () => {} })
  const bridge = fakeBridge(bridgeOutcome)
  const controlPlane = fakeControlPlane()
  const { handler } = registerRoutes({ webServer: { register: () => () => {} } }, { personalAgent: agent, bridge, controlPlane, log: () => {} })
  try {
    await run({ agent, eventStore, bridge, controlPlane, handler })
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('路由：GET 返回当前白名单，POST 非法输入 400', async () => {
  await withRoutes(async ({ handler }) => {
    const got = await call(handler, { url: `${ROUTE_BASE}/personal-agent/notification-packages.json` })
    assert.equal(got.status, 200)
    assert.equal(got.json.ok, true)
    assert.equal(got.json.source, 'default')
    assert.ok(got.json.packages.includes('com.dsh.mobilebridge'))

    const badAction = await call(handler, { url: `${ROUTE_BASE}/personal-agent/notification-packages`, method: 'POST', body: JSON.stringify({ action: 'nope', package: 'com.taobao.idlefish' }) })
    assert.equal(badAction.status, 400)
    const badPkg = await call(handler, { url: `${ROUTE_BASE}/personal-agent/notification-packages`, method: 'POST', body: JSON.stringify({ action: 'add', package: 'bad pkg' }) })
    assert.equal(badPkg.status, 400)
    const protectedPkg = await call(handler, { url: `${ROUTE_BASE}/personal-agent/notification-packages`, method: 'POST', body: JSON.stringify({ action: 'remove', package: 'com.dsh.mobilebridge' }) })
    assert.equal(protectedPkg.status, 400)
    assert.equal(protectedPkg.json.error, 'protected-package')
  })
})

test('路由：授权拒绝不改配置且审计记 deny', async () => {
  await withRoutes(async ({ agent, handler, bridge }) => {
    const result = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/notification-packages`,
      method: 'POST',
      body: JSON.stringify({ action: 'add', package: 'com.taobao.idlefish' }),
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, false)
    assert.equal(result.json.error, 'approval-not-granted')
    assert.deepEqual(agent.listContentPackages().packages, ['com.coloros.alarmclock', 'com.dsh.mobilebridge'])
    const audit = agent.listAudit({ limit: 10 }).filter((entry) => entry.action === 'update-content-packages')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].decision, 'denied')
    assert.equal(agent.verifyAudit().ok, true)
    assert.equal(bridge.requests.length, 0)
  }, { bridgeOutcome: 'rejected' })
})

test('路由：授权通过则应用配置、审计 allowed 并推 update_config 帧', async () => {
  await withRoutes(async ({ agent, handler, controlPlane }) => {
    const result = await call(handler, {
      url: `${ROUTE_BASE}/personal-agent/notification-packages`,
      method: 'POST',
      body: JSON.stringify({ action: 'add', package: 'com.taobao.idlefish' }),
    })
    assert.equal(result.status, 200)
    assert.equal(result.json.ok, true)
    assert.deepEqual(result.json.added, ['com.taobao.idlefish'])
    assert.equal(result.json.devicesNotified, 1)
    assert.equal(controlPlane.frames.length, 1)
    assert.equal(controlPlane.frames[0].deviceId, 'dev1')
    assert.equal(controlPlane.frames[0].frame.type, 'update_config')
    assert.equal(controlPlane.frames[0].frame.config, 'notification_content_packages')
    assert.ok(controlPlane.frames[0].frame.packages.includes('com.taobao.idlefish'))
    assert.equal(agent.listContentPackages().source, 'settings')
    const audit = agent.listAudit({ limit: 10 }).filter((entry) => entry.action === 'update-content-packages')
    assert.equal(audit.length, 1)
    assert.equal(audit[0].decision, 'allowed')
    assert.equal(agent.verifyAudit().ok, true)
  })
})

test('包名正则与既有 PACKAGE_RE 一致', () => {
  assert.ok(PACKAGE_RE.test('com.taobao.idlefish'))
  assert.ok(PACKAGE_RE.test('org.telegram.messenger'))
  assert.ok(!PACKAGE_RE.test('bad name'))
  assert.ok(!PACKAGE_RE.test(''))
})
