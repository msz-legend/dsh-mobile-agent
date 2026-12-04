// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 第二公网通道（backupPublicBase）路由测试。
 * 关注点：loopback 边界、http/https 校验、tunnel.json 持久化、channels 列表真实出现 public-backup。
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
import { registerRoutes } from '../lib/routes.js'
import { readTunnelFile, writeTunnelFile } from '../lib/cloudflare-setup.js'

const log = () => undefined

const makeEnv = () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-backup-'))
  const config = {
    maxDevices: 5,
    approvalTimeoutMs: 60_000,
    approvalTimeoutRemoteMs: 90_000,
    alwaysScope: 'session',
    edgePort: 8787,
    tunnelMode: 'token',
    tunnelEnabled: false,
    tunnelToken: 'token',
    publicBase: 'https://primary.example',
    backupPublicBase: '',
    tunnelBin: 'cloudflared',
  }
  writeTunnelFile(tmpRoot, { token: 'token', publicBase: 'https://primary.example' })
  const store = createStore(tmpRoot)
  const pairing = createPairing({ config, store, log })
  const binding = createBindingManager({ dir: tmpRoot, log })
  const hub = createEventHub(log)

  let handler
  const ctx = {
    webServer: {
      register: ({ handler: h }) => {
        handler = h
        return () => undefined
      },
    },
  }
  registerRoutes(ctx, {
    config,
    pairing,
    binding,
    hub,
    bridge: { pendingCount: () => 0, pending: () => [], replayRequests: () => undefined, decide: () => ({ ok: false }) },
    always: { list: () => [], revoke: () => true },
    store,
    log,
    getPublicBase: async () => config.publicBase,
    getLaunchUrl: () => undefined,
    getEdgeStatus: () => ({}),
    tunnel: { status: () => ({ enabled: false, mode: 'token', running: false }), stop: async () => undefined },
    hostLogin: undefined,
    clientHello: { count: 0 },
    setPublicBase: (value) => { config.publicBase = value },
    rebuildTunnel: async () => undefined,
    notify: { getChannels: () => ({}), setChannel: () => ({ ok: true }) },
  })

  const server = http.createServer((req, res) => handler(req, res))
  const ready = new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const request = async (method, pathname, options = {}) => {
    await ready
    const headers = { ...(options.headers ?? {}) }
    const init = { method, headers, redirect: 'manual' }
    if (options.body !== undefined) {
      init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
      if (headers['content-type'] === undefined) headers['content-type'] = 'application/json'
    }
    const response = await fetch(`http://127.0.0.1:${server.address().port}` + pathname, init)
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: response.status, json }
  }

  return {
    request,
    config,
    file: () => readTunnelFile(tmpRoot),
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    },
  }
}

let passed = 0
const check = (name, fn) => {
  fn()
  passed += 1
  console.log('PASS ' + name)
}

const env = makeEnv()
try {
  const get = await env.request('GET', '/plugins/dsh-mobile-bridge/backup-public.json')
  check('B1 GET 默认空', () => {
    assert.equal(get.status, 200)
    assert.equal(get.json.backupPublicBase, '')
  })

  const nonLoopback = await env.request('GET', '/plugins/dsh-mobile-bridge/backup-public.json', {
    headers: { 'x-dmb-forwarded-for': '9.9.9.9' },
  })
  check('B2 非 loopback 被拒', () => assert.equal(nonLoopback.status, 403))

  const invalid = await env.request('POST', '/plugins/dsh-mobile-bridge/backup-public/pin', {
    body: { backupPublicBase: 'ftp://backup.example' },
  })
  check('B3 非 http(s) 被拒', () => {
    assert.equal(invalid.status, 400)
    assert.equal(env.config.backupPublicBase, '')
  })

  const pinned = await env.request('POST', '/plugins/dsh-mobile-bridge/backup-public/pin', {
    body: { backupPublicBase: 'http://127.0.0.1:1/' },
  })
  check('B4 pin 立即生效并写 tunnel.json（TCP 隧道 http base）', () => {
    assert.equal(pinned.status, 200)
    assert.equal(env.config.backupPublicBase, 'http://127.0.0.1:1')
    assert.equal(env.file().backupPublicBase, 'http://127.0.0.1:1')
    assert.equal(pinned.json.reachable, false)
  })

  const channels = await env.request('GET', '/plugins/dsh-mobile-bridge/channels.json')
  check('B5 channels.json 含 public-backup 且排在 lan 前', () => {
    assert.equal(channels.status, 200)
    const list = channels.json.channels ?? []
    assert.equal(list[1]?.kind, 'public-backup')
    assert.ok(list.some((c) => c.kind === 'lan'))
    assert.ok(list.findIndex((c) => c.kind === 'public-backup') < list.findIndex((c) => c.kind === 'lan'))
  })

  const cleared = await env.request('POST', '/plugins/dsh-mobile-bridge/backup-public/pin', {
    body: { backupPublicBase: '' },
  })
  check('B6 清空只删除 backup 键', () => {
    assert.equal(cleared.status, 200)
    assert.equal(env.config.backupPublicBase, '')
    assert.equal('backupPublicBase' in env.file(), false)
    assert.equal(env.file().publicBase, 'https://primary.example')
  })
} finally {
  await env.close()
}

console.log(`backup-public routes: ${passed} checks passed`)
