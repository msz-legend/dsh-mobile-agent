// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveLaunchUrl } from '../lib/host-launch-url.js'

/** 模拟 Cordis 的 ctx.emit：按事件名把参数交给所有监听器。 */
const makeCtx = (listeners) => ({
  emit(target, event, ...args) {
    for (const listener of listeners[event] ?? []) listener(...args)
  },
})

const tokenListener = (token) => (baseUrl, entries) => {
  entries.push({ label: 'dsh web', url: `https://public.example${new URL(baseUrl).pathname}?token=${token}`, open: true })
}

test('entry-url 事件提供 token → 拼回 loopback URL', () => {
  const ctx = makeCtx({ 'webserver/entry-url': [tokenListener('LAUNCH_TOKEN')] })
  const url = resolveLaunchUrl({ ctx, webServer: {}, connection: {}, port: 60441 })
  assert.equal(url, 'http://127.0.0.1:60441/?token=LAUNCH_TOKEN')
})

test('多个 entry 时取第一个带 token 的，并忽略无关 entry', () => {
  const ctx = makeCtx({
    'webserver/entry-url': [
      (base, entries) => entries.push({ label: 'docs', url: 'https://docs.example/' }),
      tokenListener('SECOND'),
    ],
  })
  const url = resolveLaunchUrl({ ctx, webServer: {}, connection: {}, port: 8787 })
  assert.equal(url, 'http://127.0.0.1:8787/?token=SECOND')
})

test('没有 Token 插件时回退到旧 connection.authenticatedUrl', () => {
  const ctx = makeCtx({})
  const connection = {
    authenticatedUrl: (base) => `${base}?token=LEGACY`,
  }
  const url = resolveLaunchUrl({ ctx, webServer: {}, connection, port: 60441 })
  assert.equal(url, 'http://127.0.0.1:60441/?token=LEGACY')
})

test('entry-url 抛错时仍能走旧 API 回退', () => {
  const logs = []
  const ctx = {
    emit() {
      throw new Error('emit failed')
    },
  }
  const connection = { authenticatedUrl: () => 'http://127.0.0.1:60441/?token=LEGACY2' }
  const url = resolveLaunchUrl({
    ctx,
    webServer: {},
    connection,
    port: 60441,
    log: (message) => logs.push(message),
  })
  assert.equal(url, 'http://127.0.0.1:60441/?token=LEGACY2')
  assert.ok(logs.some((line) => line.includes('emit failed')))
})

test('带 webServer 目标分发拿不到 entry 时退化为无目标分发', () => {
  const calls = []
  const ctx = {
    emit(...args) {
      calls.push(args.length)
      if (args.length === 4) return
      tokenListener('FALLBACK')(args[1], args[2])
    },
  }
  const url = resolveLaunchUrl({ ctx, webServer: {}, port: 60441 })
  assert.equal(url, 'http://127.0.0.1:60441/?token=FALLBACK')
  assert.deepEqual(calls, [4, 3])
})

test('两种来源都不可用时返回 undefined，不抛错', () => {
  const ctx = makeCtx({})
  const url = resolveLaunchUrl({ ctx, webServer: {}, connection: {}, port: 60441 })
  assert.equal(url, undefined)
})
