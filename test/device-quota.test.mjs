// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 设备分种类配额测试：APP（原生 Android，UA: dsh-mobile-bridge-android）最多 1 台且新配对自动替换旧 APP；
 * Web（浏览器 / PWA / 无 kind 的历史记录）最多 3 台；全局 maxDevices 仍是硬上限。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createPairing } from '../lib/pairing.js'
import { createBindingManager } from '../lib/binding.js'
import { createEventHub } from '../lib/events.js'
import { registerRoutes, ROUTE_BASE } from '../lib/routes.js'

const PASSWORD = 'quota-pass-123'
const APP_UA = 'dsh-mobile-bridge-android/1.0'
const WEB_UA = 'Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120'
const log = () => undefined

const makeEnv = ({ maxDevices = 5, maxAppDevices = 1, maxWebDevices = 3 } = {}) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-quota-'))
  const config = {
    maxDevices,
    maxAppDevices,
    maxWebDevices,
    approvalTimeoutMs: 60_000,
    approvalTimeoutRemoteMs: 90_000,
    alwaysScope: 'session',
    tunnelMode: 'quick',
    tunnelEnabled: false,
  }
  const store = createStore(tmpRoot)
  const pairing = createPairing({ config, store, log })
  const binding = createBindingManager({ dir: tmpRoot, log, randomPassword: () => PASSWORD })
  binding.ensure()
  const hub = createEventHub(log)
  const disconnected = []
  const controlDisconnected = []
  const realDisconnect = hub.disconnectDevice
  hub.disconnectDevice = (deviceId) => { disconnected.push(deviceId); return realDisconnect(deviceId) }
  const controlPlane = { disconnectDevice: (id) => { controlDisconnected.push(id); return 0 } }

  let captured
  const ctx = { webServer: { register: ({ handler }) => { captured = handler; return () => undefined } } }
  registerRoutes(ctx, {
    config,
    pairing,
    binding,
    quickLink: undefined,
    hub,
    bridge: { pendingCount: () => 0, pending: () => [], replayRequests: () => undefined, decide: () => ({ ok: false }) },
    always: { list: () => [], revoke: () => true },
    store,
    log,
    getPublicBase: async () => 'http://127.0.0.1:8787',
    getLaunchUrl: () => undefined,
    getEdgeStatus: () => ({}),
    tunnel: undefined,
    hostLogin: undefined,
    controlPlane,
    clientHello: { count: 0 },
    setPublicBase: () => undefined,
    rebuildTunnel: async () => undefined,
    notify: { getChannels: () => ({}), setChannel: () => ({ ok: true }), dispatch: () => undefined },
    pairLimiter: () => true,
  })

  const server = http.createServer((req, res) => captured(req, res))
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = () => `http://127.0.0.1:${server.address().port}`

  const pair = async ({ name, password = PASSWORD, code, ua = WEB_UA }) => {
    await ready
    const body = code !== undefined
      ? new URLSearchParams({ name, code }).toString()
      : new URLSearchParams({ name, password }).toString()
    const response = await fetch(origin() + `${ROUTE_BASE}/pair`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': ua },
      body,
    })
    const setCookie = response.headers.get('set-cookie') ?? ''
    const dmb = setCookie.match(/(?:^|;\s*)dmb=([^;]+)/)?.[1]
    const text = await response.text()
    return { status: response.status, dmb, setCookie, text }
  }

  return {
    config,
    pairing,
    hub,
    disconnected,
    controlDisconnected,
    pair,
    request: async (method, pathname) => {
      await ready
      const response = await fetch(origin() + pathname, { method, headers: { 'x-test-loopback': '1' } })
      const text = await response.text()
      let json
      try { json = JSON.parse(text) } catch { json = undefined }
      return { status: response.status, text, json }
    },
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    },
  }
}

let passed = 0
const pass = (name) => { passed += 1; console.log('PASS', name) }

// Q1: APP UA 产生 kind=app 设备，Web UA 产生 kind=web 设备。
{
  const env = makeEnv()
  const a = await env.pair({ name: 'phone-a', ua: APP_UA })
  assert.equal(a.status, 303)
  assert.ok(a.dmb)
  const w = await env.pair({ name: 'laptop', ua: WEB_UA })
  assert.equal(w.status, 303)
  assert.ok(w.dmb)
  const kinds = env.pairing.listDevices().filter((d) => d.revoked !== true).map((d) => d.kind)
  assert.deepEqual(kinds.sort(), ['app', 'web'])
  pass('Q1 app/web kind classified by User-Agent')
  await env.close()
}

// Q2: 第二个 APP 自动替换第一个 APP —— 旧令牌立即失效，hub 收到断开指令，Web 设备不受影响。
{
  const env = makeEnv()
  const a1 = await env.pair({ name: 'old-app', ua: APP_UA })
  const w = await env.pair({ name: 'web-1', ua: WEB_UA })
  const a2 = await env.pair({ name: 'new-app', ua: APP_UA })
  assert.equal(a2.status, 303)
  const active = env.pairing.listDevices().filter((d) => d.revoked !== true)
  assert.equal(active.length, 2)
  assert.equal(active.filter((d) => d.kind === 'app').length, 1)
  assert.equal(active.filter((d) => d.kind === 'web').length, 1)
  assert.equal(env.pairing.authenticate(a1.dmb), undefined, 'old app token revoked')
  assert.ok(env.pairing.authenticate(w.dmb), 'web token still valid')
  assert.ok(env.pairing.authenticate(a2.dmb), 'new app token valid')
  assert.equal(env.disconnected.length, 1, 'old app SSE stream disconnected')
  assert.equal(env.controlDisconnected.length, 1, 'old app control WebSocket disconnected')
  pass('Q2 second APP auto-replaces first, web untouched, SSE + control WS disconnected')
  await env.close()
}

// Q3: Web 第 4 台被拒绝（429），APP 槽位不受影响。
{
  const env = makeEnv({ maxDevices: 5 })
  for (let i = 1; i <= 3; i += 1) {
    const r = await env.pair({ name: `web-${i}`, ua: WEB_UA })
    assert.equal(r.status, 303, `web ${i} should bind`)
  }
  const over = await env.pair({ name: 'web-4', ua: WEB_UA })
  assert.equal(over.status, 429)
  assert.equal(over.dmb, undefined)
  assert.match(over.text || '', /设备上限/)
  assert.equal(env.pairing.listDevices().filter((d) => d.revoked !== true && d.kind === 'web').length, 3)
  const a = await env.pair({ name: 'app-1', ua: APP_UA })
  assert.equal(a.status, 303, 'app slot independent of web cap')
  pass('Q3 4th Web rejected with 429, APP slot independent')
  await env.close()
}

// Q4: 历史无 kind 记录按 web 计算，占 web 配额。
{
  const env = makeEnv()
  env.pairing.issueDevice('legacy-1', 'Legacy-Browser')
  env.pairing.issueDevice('legacy-2', 'Legacy-Browser')
  env.pairing.issueDevice('legacy-3', 'Legacy-Browser')
  const over = await env.pair({ name: 'web-4', ua: WEB_UA })
  assert.equal(over.status, 429)
  pass('Q4 legacy no-kind devices count toward web quota')
  await env.close()
}

// Q5: 全局 maxDevices 硬上限仍生效（APP 自动替换不能绕过）。
{
  const env = makeEnv({ maxDevices: 2, maxWebDevices: 3 })
  await env.pair({ name: 'app-1', ua: APP_UA })
  await env.pair({ name: 'web-1', ua: WEB_UA })
  const a2 = await env.pair({ name: 'app-2', ua: APP_UA })
  assert.equal(a2.status, 303, 'APP auto-replace frees a slot')
  const active = env.pairing.listDevices().filter((d) => d.revoked !== true)
  assert.equal(active.length, 2)
  pass('Q5 global maxDevices hard ceiling still enforced')
  await env.close()
}

// Q6: 状态接口暴露分类配额。
{
  const env = makeEnv()
  const s = await env.request('GET', `${ROUTE_BASE}/status`)
  assert.equal(s.status, 200)
  assert.equal(s.json.config.maxAppDevices, 1)
  assert.equal(s.json.config.maxWebDevices, 3)
  const d = await env.request('GET', `${ROUTE_BASE}/devices.json`)
  assert.equal(d.status, 200)
  assert.equal(d.json.maxAppDevices, 1)
  assert.equal(d.json.maxWebDevices, 3)
  pass('Q6 status/devices.json expose per-kind quotas')
  await env.close()
}

console.log(`${passed} checks passed`)
