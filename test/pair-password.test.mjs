// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 绑定页 HTTP 集成测试：密码是唯一闸门，密码正确即直接发设备令牌。
 *
 * 覆盖测试方案 P1-P9：去扫码自动同意、去桌面确认弹窗、限速、loopback 边界、
 * 已删路由 404、设备上限。真实 http server 包裹 registerRoutes 的 handler。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { createStore } from '../lib/store.js'
import { createPairing } from '../lib/pairing.js'
import { createBindingManager } from '../lib/binding.js'
import { createQuickLink } from '../lib/quick-link.js'
import { createEventHub } from '../lib/events.js'
import { registerRoutes, createPairAttemptLimiter, pollKeyOf, ROUTE_BASE } from '../lib/routes.js'

const PASSWORD = 'test-pass-123'
const log = () => undefined
const routesTextForQr = () => fs.readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')

const makeEnv = ({ maxDevices = 5, pairLimiter, presetDevices = 0, randomPassword = () => PASSWORD, quickLink, controlPlane } = {}) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-bind-'))
  const config = {
    maxDevices,
    approvalTimeoutMs: 60_000,
    approvalTimeoutRemoteMs: 90_000,
    alwaysScope: 'session',
    tunnelMode: 'quick',
    tunnelEnabled: false,
    sakuraBin: 'frpc',
    tunnelBin: 'cloudflared',
  }
  const store = createStore(tmpRoot)
  const pairing = createPairing({ config, store, log })
  const binding = createBindingManager({ dir: tmpRoot, log, randomPassword })
  binding.ensure()
  for (let i = 0; i < presetDevices; i += 1) pairing.issueDevice(`preset-${i}`)
  const hub = createEventHub(log)
  const broadcasts = []
  hub.broadcastLoopback = (payload) => broadcasts.push(payload)
  const notifyCalls = []
  const publicBaseSets = []
  const rebuildCalls = []

  let captured
  const ctx = {
    webServer: {
      register: ({ handler }) => {
        captured = handler
        return () => undefined
      },
    },
  }

  registerRoutes(ctx, {
    config,
    pairing,
    binding,
    quickLink,
    hub,
    bridge: { pendingCount: () => 0, pending: () => [], replayRequests: () => undefined, decide: () => ({ ok: false }) },
    always: { list: () => [], revoke: () => true },
    store,
    log,
    getPublicBase: async () => 'http://127.0.0.1:8787',
    getLaunchUrl: () => undefined,
    getEdgeStatus: () => ({}),
    tunnel: { status: () => ({ enabled: false, mode: 'quick', running: false }), stop: async () => undefined },
    hostLogin: undefined,
    clientHello: { count: 0 },
    setPublicBase: (value) => publicBaseSets.push(value),
    rebuildTunnel: async () => { rebuildCalls.push(1) },
    controlPlane,
    notify: { getChannels: () => ({}), setChannel: () => ({ ok: true }), dispatch: (payload) => notifyCalls.push(payload) },
    pairLimiter,
  })

  const server = http.createServer((req, res) => captured(req, res))
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = () => `http://127.0.0.1:${server.address().port}`

  const request = async (method, pathname, options = {}) => {
    await ready
    const headers = { ...(options.headers ?? {}) }
    const init = { method, headers, redirect: 'manual' }
    if (options.body !== undefined) {
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
      if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
    }
    const response = await fetch(origin() + pathname, init)
    const text = await response.text()
    let data
    try { data = JSON.parse(text) } catch { data = undefined }
    return {
      status: response.status,
      text,
      json: data,
      location: response.headers.get('location'),
      setCookie: response.headers.get('set-cookie') ?? '',
    }
  }

  return {
    request,
    config,
    pairing,
    binding,
    broadcasts,
    notifyCalls,
    publicBaseSets,
    rebuildCalls,
    tmpRoot,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    },
  }
}

const form = (fields) => {
  const body = new URLSearchParams(fields).toString()
  return { body, headers: { 'content-type': 'application/x-www-form-urlencoded' } }
}

let passed = 0
const pass = (name) => {
  passed += 1
  console.log('PASS', name)
}

// P1：正确密码 + 手机侧转发头 → 直接 303 + dmb cookie，无桌面确认、无通知、无广播。
{
  const env = makeEnv()
  try {
    const res = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: PASSWORD, name: 'phone' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '1.2.3.4', 'x-dmb-proto': 'http' },
    })
    assert.equal(res.status, 303)
    assert.equal(res.location, '/')
    assert.match(res.setCookie, /dmb=[^;]+/)
    assert.doesNotMatch(res.setCookie, /; Secure/i, 'http 明文场景不应假装安全')
    assert.equal(env.broadcasts.length, 0, '不得广播 pair-request')
    assert.equal(env.notifyCalls.length, 0, '不得发送配对通知')
    assert.equal(env.pairing.listDevices().length, 1)
    pass('P1 correct password binds directly over HTTP (no confirm, no notify)')

    const httpsRes = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: PASSWORD, name: 'phone-https' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '1.2.3.5', 'x-dmb-proto': 'https' },
    })
    assert.equal(httpsRes.status, 303)
    assert.match(httpsRes.setCookie, /; Secure/i)
    pass('P1b https request gets Secure cookie')
  } finally {
    await env.close()
  }
}

// P2 / P3：错误密码与空密码 → 403 + 错误文案，不下发设备令牌。
{
  const env = makeEnv()
  try {
    const wrong = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: 'wrong-one' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '2.2.2.2' },
    })
    assert.equal(wrong.status, 403)
    assert.match(wrong.text, /绑定密码不正确/)
    assert.doesNotMatch(wrong.setCookie, /dmb=/)

    const empty = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: '' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '2.2.2.3' },
    })
    assert.equal(empty.status, 403)
    assert.doesNotMatch(empty.setCookie, /dmb=/)
    assert.equal(env.pairing.listDevices().length, 0)
    pass('P2/P3 wrong or empty password is 403 without device cookie')
  } finally {
    await env.close()
  }
}

// P4：同一来源 10 次/分钟滑动窗口；窗口推进后恢复。
{
  let clock = 1_000_000
  const limiter = createPairAttemptLimiter({ perMinute: 10, now: () => clock })
  const env = makeEnv({ pairLimiter: limiter })
  const ip = '3.3.3.3'
  const post = (password) => env.request('POST', `${ROUTE_BASE}/pair`, {
    ...form({ password }),
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': ip },
  })
  try {
    for (let i = 0; i < 10; i += 1) {
      const res = await post('nope')
      assert.equal(res.status, 403, `attempt ${i + 1} should be 403`)
    }
    const eleventh = await post('nope')
    assert.equal(eleventh.status, 429)
    assert.match(eleventh.text, /尝试过于频繁/)
    const stillBlocked = await post(PASSWORD)
    assert.equal(stillBlocked.status, 429, '正确密码在窗口内也应被挡住')
    clock += 61_000
    const recovered = await post(PASSWORD)
    assert.equal(recovered.status, 303)
    assert.match(recovered.setCookie, /dmb=/)
    pass('P4 pair limiter 10/min with injectable clock')
  } finally {
    await env.close()
  }
}

// P5：loopback 直发同样密码正确即绑定，无确认弹窗。
{
  const env = makeEnv()
  try {
    const res = await env.request('POST', `${ROUTE_BASE}/pair`, form({ password: PASSWORD, name: 'desktop' }))
    assert.equal(res.status, 303)
    assert.equal(res.location, '/')
    assert.equal(env.broadcasts.length, 0)
    pass('P5 loopback direct POST binds without desktop confirmation')
  } finally {
    await env.close()
  }
}

// P6：绑定信息仅 loopback 可读，含明文密码与纯 URL 二维码，不含一次性 code。
{
  const env = makeEnv()
  try {
    const ok = await env.request('GET', `${ROUTE_BASE}/pairing.json`)
    assert.equal(ok.status, 200)
    assert.equal(ok.json?.password, PASSWORD)
    assert.equal(ok.json?.publicBase, 'http://127.0.0.1:8787')
    assert.equal(ok.json?.pairUrl, `http://127.0.0.1:8787${ROUTE_BASE}/pair`)
    assert.equal(Object.prototype.hasOwnProperty.call(ok.json, 'code'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(ok.json, 'expiresAt'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(ok.json, 'pendingConfirm'), false)
    assert.equal(typeof ok.json?.qrDataUrl, 'string')
    assert.ok(ok.json.qrDataUrl.startsWith('data:image/png;base64,'))

    const blocked = await env.request('GET', `${ROUTE_BASE}/pairing.json`, {
      headers: { 'x-dmb-forwarded-for': '5.5.5.5' },
    })
    assert.equal(blocked.status, 403)
    assert.equal(blocked.json?.error, 'loopback-only')
    pass('P6 /pairing.json reveals password to loopback only, no one-time code')
  } finally {
    await env.close()
  }
}

// P7：绑定页无自动提交脚本、密码输入框、二维码地址不含 #。
{
  const env = makeEnv()
  try {
    const page = await env.request('GET', `${ROUTE_BASE}/pair`)
    assert.equal(page.status, 200)
    assert.match(page.text, /name="password"/)
    assert.doesNotMatch(page.text, /requestSubmit/)
    assert.doesNotMatch(page.text, /location\.hash/)
    assert.match(page.text, /<img class="qr"/)
    const info = await env.request('GET', `${ROUTE_BASE}/pairing.json`)
    assert.equal(info.json?.pairUrl.includes('#'), false)
    pass('P7 pair page has no QR auto-submit and no hash-embedded code')
  } finally {
    await env.close()
  }
}

// P8：旧确认状态机路由已彻底删除（notify stub 已装配，故应落到 404 而非 503）。
{
  const env = makeEnv()
  try {
    const state = await env.request('GET', `${ROUTE_BASE}/pair/state?confirmId=cfm_x`)
    assert.equal(state.status, 404)
    assert.equal(state.json?.error, 'not-found')
    const confirm = await env.request('POST', `${ROUTE_BASE}/devices/confirm`, { body: { confirmId: 'cfm_x', decision: 'allow' } })
    assert.equal(confirm.status, 404)
    pass('P8 removed confirmation routes return 404')
  } finally {
    await env.close()
  }
}

// P9：设备上限时正确密码也被拒绝，且不会多发令牌。
{
  const env = makeEnv({ maxDevices: 1, presetDevices: 1 })
  try {
    const res = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: PASSWORD, name: 'overflow' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '6.6.6.6' },
    })
    assert.equal(res.status, 429)
    assert.match(res.text, /设备上限/)
    assert.doesNotMatch(res.setCookie, /dmb=/)
    assert.equal(env.pairing.listDevices().length, 1)
    pass('P9 device limit rejects a correct password')
  } finally {
    await env.close()
  }
}

// P10：绑定密码重生成 / 自定义（loopback only，长度校验，旧密码立即失效）。
{
  let generated = 0
  const rotating = () => (generated++ === 0 ? PASSWORD : 'regenerated-pass-456')
  const env = makeEnv({ randomPassword: rotating })
  try {
    const regenerated = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, { body: { password: '' } })
    assert.equal(regenerated.status, 200)
    assert.equal(regenerated.json.ok, true)
    assert.equal(typeof regenerated.json.password, 'string')
    assert.notEqual(regenerated.json.password, PASSWORD)
    assert.equal(regenerated.json.hasCustomBinding, false)
    const rotated = regenerated.json.password

    const tooShort = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, { body: { password: '12345' } })
    assert.equal(tooShort.status, 400)
    assert.equal(tooShort.json.error, 'binding-password-length')

    const custom = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, { body: { password: 'my-custom-secret' } })
    assert.equal(custom.status, 200)
    assert.equal(custom.json.password, 'my-custom-secret')
    assert.equal(custom.json.hasCustomBinding, true)

    const denied = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, {
      body: { password: '' },
      headers: { 'x-dmb-forwarded-for': '9.9.9.9' },
    })
    assert.equal(denied.status, 403)
    assert.equal(denied.json.error, 'loopback-only')

    const wrong = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: PASSWORD, name: 'old-secret' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '8.8.8.8' },
    })
    assert.equal(wrong.status, 403)
    assert.equal(env.pairing.listDevices().length, 0)

    const good = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: 'my-custom-secret', name: 'new-secret' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '8.8.8.8' },
    })
    assert.equal(good.status, 303)
    assert.match(good.setCookie, /dmb=/)
    assert.equal(env.pairing.listDevices().length, 1)
    assert.notEqual(rotated, 'my-custom-secret')
    pass('P10 binding password rotate/custom works, loopback-only, old password invalidated')
  } finally {
    await env.close()
  }
}

// Q1：/quick-link 仅 loopback 可读，生成 6 位码 + deep-link + 二维码，且不污染 pairing.json。
{
  const quickLink = createQuickLink({ randomCode: () => '483905' })
  const env = makeEnv({ quickLink })
  try {
    const ok = await env.request('POST', `${ROUTE_BASE}/quick-link`, { body: {} })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.code, '483905')
    assert.equal(ok.json.publicBase, 'http://127.0.0.1:8787')
    assert.match(ok.json.deepLink, /^dshmobile:\/\/pair\/\?base=/)
    assert.match(ok.json.deepLink, /code=483905$/)
    assert.equal(ok.json.webUrl, 'http://127.0.0.1:8787/plugins/dsh-mobile-bridge/pair?base=http%3A%2F%2F127.0.0.1%3A8787&code=483905')
    assert.equal(typeof ok.json.qrDataUrl, 'string')
    assert.match(ok.json.qrDataUrl, /^data:image\/png;base64,/)
    assert.match(routesTextForQr(), /const qr = await qrDataUrl\(webUrl\)/, '二维码必须编码 webUrl 而非仅 APP 深链')
    assert.ok(ok.json.expiresAt > ok.json.ttlMs)

    const blocked = await env.request('POST', `${ROUTE_BASE}/quick-link`, {
      body: {},
      headers: { 'x-dmb-forwarded-for': '6.6.6.6' },
    })
    assert.equal(blocked.status, 403)
    assert.equal(blocked.json.error, 'loopback-only')

    const info = await env.request('GET', `${ROUTE_BASE}/pairing.json`)
    assert.equal(Object.prototype.hasOwnProperty.call(info.json, 'code'), false)
    pass('Q1 /quick-link loopback-only, returns code + deep-link + QR, pairing.json unchanged')
  } finally {
    await env.close()
  }
}

// Q2：code 分支发设备令牌；重放失败（单次），错误密码仍 403。
{
  const quickLink = createQuickLink({ randomCode: () => '777888' })
  const env = makeEnv({ quickLink })
  try {
    const gen = await env.request('POST', `${ROUTE_BASE}/quick-link`, { body: {} })
    const code = gen.json.code

    const first = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ code, name: 'scan-phone' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '7.7.7.7' },
    })
    assert.equal(first.status, 303)
    assert.match(first.setCookie, /dmb=/)
    assert.equal(env.pairing.listDevices().length, 1)

    const replay = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ code, name: 'replay-phone' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '7.7.7.7' },
    })
    assert.equal(replay.status, 403)
    assert.match(replay.text, /name="code" value="777888"/, '失败重试应保留一次性码，不让用户重新扫码')
    assert.equal(env.pairing.listDevices().length, 1, 'replay must not issue a second device')

    const pw = await env.request('POST', `${ROUTE_BASE}/pair`, {
      ...form({ password: PASSWORD, name: 'pw-phone' }),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-dmb-forwarded-for': '7.7.7.7' },
    })
    assert.equal(pw.status, 303)
    assert.equal(env.pairing.listDevices().length, 2, 'legacy password path still works')
    pass('Q2 code issues device once, replay rejected, legacy password still works')
  } finally {
    await env.close()
  }
}

// Q3：带 code 的 /pair 页面首屏给一键绑定（隐藏 code），密码表单收进折叠兜底区；非法 code 退回密码表单。
{
  const env = makeEnv()
  try {
    const oneTap = await env.request('GET', `${ROUTE_BASE}/pair?code=483905&base=http%3A%2F%2F127.0.0.1%3A8787`)
    assert.equal(oneTap.status, 200)
    assert.match(oneTap.text, /name="code" value="483905"/)
    assert.match(oneTap.text, /class="onetap"/)
    assert.match(oneTap.text, /<details class="manualbox">/)
    assert.match(oneTap.text, /name="password"/, '兜底密码表单必须保留')
    assert.doesNotMatch(oneTap.text, /name="password"[^>]*autofocus/, '一键入口不应把焦点抢到折叠区密码框')
    assert.doesNotMatch(oneTap.text, /requestSubmit/)
    assert.doesNotMatch(oneTap.text, /location\.hash/)

    const invalid = await env.request('GET', `${ROUTE_BASE}/pair?code=abc`)
    assert.equal(invalid.status, 200)
    assert.doesNotMatch(invalid.text, /name="code"/)
    assert.match(invalid.text, /name="password"[^>]*autofocus/)
    assert.doesNotMatch(invalid.text, /<details class="manualbox">/)
    pass('Q3 /pair?code= one-tap + collapsed password fallback; invalid code keeps password form')
  } finally {
    await env.close()
  }
}

// C3 / C4：静态契约——旧状态机符号消失，新 SakuraFrp 符号存在。
{
  const routesText = fs.readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  assert.doesNotMatch(routesText, /confirmWaitPage\(/)
  assert.doesNotMatch(routesText, /stageConfirm\(/)
  assert.doesNotMatch(routesText, /resolveConfirm\(/)
  assert.doesNotMatch(routesText, /pendingConfirm/)
  assert.doesNotMatch(routesText, /type: 'pair-request'/)
  assert.match(routesText, /\/sakura\/setup/)
  assert.match(routesText, /createPairAttemptLimiter/)
  const indexText = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.doesNotMatch(indexText, /autoApprovePairing/)
  assert.doesNotMatch(indexText, /pairingMaxAttempts/)
  assert.doesNotMatch(indexText, /pairConfirmTtlMs/)
  assert.match(indexText, /createSakuraFrp/)
  assert.match(indexText, /rebuildTunnel/)
  pass('C3/C4 static contracts: old pairing state machine removed, SakuraFrp wired')
}

// C-8a：pollKeyOf——frpc 回源（forwarded=loopback 且无 cf-connecting-ip）按 UA 分桶，
// 不同客户端不再共享同一个限速桶；cf 头与真实 forwarded IP 行为不变。
{
  const uaKey = (ua) => pollKeyOf({ headers: { 'x-dmb-forwarded-for': '127.0.0.1', 'user-agent': ua } })
  const appKey = uaKey('dsh-mobile-bridge-android/1.0')
  const chromeKey = uaKey('Mozilla/5.0 (Linux; Android 10) Chrome/120')
  assert.match(appKey, /^ua:/, 'loopback-no-cf must bucket by UA, not shared loopback')
  assert.match(chromeKey, /^ua:/)
  assert.notEqual(appKey, chromeKey, 'different UA must not share a bucket')
  assert.equal(uaKey('Mozilla/5.0 (Linux; Android 10) Chrome/120'), chromeKey, 'same UA shares bucket')
  assert.equal(pollKeyOf({ headers: { 'x-dmb-forwarded-for': '::1' } }).startsWith('ua:'), true, '::1 也走 UA 桶')
  assert.equal(
    pollKeyOf({ headers: { 'x-dmb-forwarded-for': '127.0.0.1', 'cf-connecting-ip': '5.6.7.8' } }),
    'cf:5.6.7.8',
    'cf-connecting-ip 优先于 UA 桶',
  )
  assert.equal(pollKeyOf({ headers: {}, socket: { remoteAddress: '9.9.9.9' } }), '9.9.9.9', '直连 IP 不变')
  assert.equal(pollKeyOf({ headers: { 'x-dmb-forwarded-for': '203.0.113.9' } }), '203.0.113.9', '真实 forwarded 不变')
  pass('C-8a pollKeyOf: loopback-without-cf falls back to per-UA bucket')
}

// C-8b：UA 桶放宽阈值——cloudflare 回源有真实 IP 维持 10 次/分钟，
// frpc 回源只有 UA 维度，同一桶里可能是不同用户，放宽到 30 次/分钟防连坐。
{
  let clock = 1_000_000
  const limiter = createPairAttemptLimiter({ perMinute: 2, relaxedPerMinute: 4, now: () => clock })
  assert.equal(limiter('3.3.3.3'), true)
  assert.equal(limiter('3.3.3.3'), true)
  assert.equal(limiter('3.3.3.3'), false, 'IP 桶维持原阈值 2')
  for (let i = 0; i < 4; i += 1) {
    assert.equal(limiter('ua:Mozilla/5.0'), true, `ua bucket attempt ${i + 1} allowed`)
  }
  assert.equal(limiter('ua:Mozilla/5.0'), false, 'ua 桶放宽到 4')
  assert.equal(limiter.remaining('ua:Mozilla/5.0'), 0)
  clock += 61_000
  assert.equal(limiter('ua:Mozilla/5.0'), true, '窗口滑动后恢复')
  pass('C-8b limiter applies relaxed threshold to ua: buckets only')
}

// C-10：配额满时先拒绝、不消费一次性码——二维码对用户仍是「自己的问题」，
// 明示「二维码已失效，请回电脑重新生成」；腾出槽位后同一码还能完成绑定。
{
  const quickLink = createQuickLink({ randomCode: () => '042857' })
  const issued = quickLink.issue()
  const env = makeEnv({ presetDevices: 3, quickLink })
  try {
    const blocked = await env.request('POST', `${ROUTE_BASE}/pair`, form({ name: 'web-4', code: issued.code }))
    assert.equal(blocked.status, 429)
    assert.match(blocked.text, /二维码已失效，请回电脑重新生成/)
    assert.equal(quickLink.describe().pending, 1, '配额拒绝不得消费一次性码')
    const activeBefore = env.pairing.listDevices().filter((d) => d.revoked !== true)
    assert.equal(activeBefore.length, 3, '配额拒绝不下发新设备')

    env.pairing.revoke(activeBefore[0].deviceId)
    const retry = await env.request('POST', `${ROUTE_BASE}/pair`, form({ name: 'web-4b', code: issued.code }))
    assert.equal(retry.status, 303, '腾出槽位后同一码可完成绑定')
    assert.equal(quickLink.describe().pending, 0, '成功绑定后码才被消费')
    pass('C-10 quota refusal does not consume quick-link code (429 with regenerate hint)')
  } finally {
    await env.close()
  }
}

// C-12：换绑定密码明示设备不受影响；revokeAll 组合动作；撤销时向当事设备推 system 通知。
{
  const directed = []
  const broadcasted = []
  const controlPlane = {
    notifyDevice: (deviceId, payload) => { directed.push({ deviceId, payload }); return 1 },
    notifyPhone: (payload) => { broadcasted.push(payload); return broadcasted.length },
  }
  const env = makeEnv({ presetDevices: 2, controlPlane })
  try {
    // a) 默认 regenerate：设备不受影响。
    const rotated = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, { body: { password: '' } })
    assert.equal(rotated.status, 200)
    assert.match(rotated.json.note.zh, /已配对设备不受影响/)
    assert.match(rotated.json.note.en, /unaffected/i)
    assert.equal(rotated.json.devicesRevoked, 0)
    assert.equal(env.pairing.listDevices().filter((d) => d.revoked !== true).length, 2, '默认 regenerate 不撤销设备')

    // b) revokeAll=true：一并撤销 + 文案明示需重新配对。
    const nuked = await env.request('POST', `${ROUTE_BASE}/binding/regenerate`, { body: { password: '', revokeAll: true } })
    assert.equal(nuked.status, 200)
    assert.equal(nuked.json.devicesRevoked, 2)
    assert.match(nuked.json.note.zh, /撤销全部已配对设备/)
    assert.equal(env.pairing.listDevices().filter((d) => d.revoked !== true).length, 0, 'revokeAll 后无在册设备')

    // c) 单台 revoke：断开前给当事设备推 kind:'system'（含重新配对指引）。
    const fresh = env.pairing.issueDevice('web-x')
    assert.ok(fresh, '补一台设备用于单台撤销')
    const revoked = await env.request('POST', `${ROUTE_BASE}/devices/revoke`, { body: { deviceId: fresh.deviceId } })
    assert.equal(revoked.status, 200)
    assert.equal(revoked.json.ok, true)
    assert.equal(directed.length, 1, '只通知当事设备一次')
    assert.equal(directed[0].deviceId, fresh.deviceId)
    assert.equal(directed[0].payload.kind, 'system')
    assert.match(directed[0].payload.body, /重新配对/)
    assert.match(directed[0].payload.body, /Pair again/i)

    // c) revoke-all：广播一条 system 通知后撤销全部。
    env.pairing.issueDevice('web-y')
    env.pairing.issueDevice('web-z')
    const all = await env.request('POST', `${ROUTE_BASE}/devices/revoke-all`, { body: {} })
    assert.equal(all.status, 200)
    // revokeAll 返回的是被写为 revoked 的全部记录数（含此前已撤销的），只断言下限与终态。
    assert.ok(all.json.revoked >= 2, `revoked count: ${all.json.revoked}`)
    assert.equal(env.pairing.listDevices().filter((d) => d.revoked !== true).length, 0, 'revoke-all 后无在册设备')
    assert.ok(broadcasted.some((p) => p.kind === 'system' && /全部已配对设备/.test(p.body)), 'revoke-all 前广播 system 通知')
    pass('C-12 regenerate note + revokeAll combo + revoke system notify')
  } finally {
    await env.close()
  }
}

console.log(`\n${passed} checks passed`)
