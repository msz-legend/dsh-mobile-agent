// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/personal-agent/event-envelope.js 的 screen_state 扩展用例：
 * 虚拟屏交还需要 App 随 screen_state 上报 `locked` / `secure` 两个布尔，
 * envelope 必须放行它们，同时保持 fail-closed：未知字段丢弃、非布尔删键。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeDeviceEvent } from '../lib/personal-agent/event-envelope.js'

const screen = (payload) => normalizeDeviceEvent({ event: 'screen_state', payload }, { now: 1000 })

test('screen_state 透传 locked / secure 布尔', () => {
  const event = screen({ state: 'on', isInteractive: true, locked: true, secure: true })
  assert.ok(event)
  assert.deepEqual(event.payload, { state: 'on', isInteractive: true, locked: true, secure: true })
})

test('screen_state 允许 locked / secure 为 false（显式解锁 != 没上报）', () => {
  const event = screen({ state: 'on', isInteractive: true, locked: false, secure: false })
  assert.equal(event.payload.locked, false)
  assert.equal(event.payload.secure, false)
})

test('screen_state 缺省 locked / secure 时不凭空造键', () => {
  const event = screen({ state: 'off' })
  assert.deepEqual(event.payload, { state: 'off' })
})

test('screen_state 非布尔的 locked / secure / isInteractive 一律删键', () => {
  const event = screen({
    state: 'on',
    isInteractive: 'true',
    locked: 1,
    secure: 'yes',
  })
  assert.deepEqual(event.payload, { state: 'on' })

  const nullish = screen({ state: 'on', locked: null, secure: undefined })
  assert.deepEqual(nullish.payload, { state: 'on' })
})

test('screen_state 非法 state 仍然整条丢弃（fail-closed 不变）', () => {
  assert.equal(screen({ state: 'unlocked', locked: true }), null)
  assert.equal(screen({ locked: true }), null)
  assert.equal(screen({ state: 'dozing' }).payload.state, 'dozing')
  assert.equal(screen({ state: 'unknown' }).payload.state, 'unknown')
})

test('screen_state 的未知字段仍然被丢弃', () => {
  const event = screen({
    state: 'on',
    locked: true,
    secure: true,
    keyguard: true,
    packageName: 'com.example.app',
    pixels: '<jpeg>',
    text: 'SECRET',
  })
  assert.deepEqual(event.payload, { state: 'on', locked: true, secure: true })
})

test('agent 自产事件照旧不参与规则触发', () => {
  assert.equal(screen({ state: 'on', locked: true, origin: 'agent' }), null)
})

test('foreground_app 的 allowed 字段不受影响', () => {
  const event = normalizeDeviceEvent({
    event: 'foreground_app',
    payload: { packageName: 'com.example.app', changed: true, locked: true },
  })
  assert.deepEqual(event.payload, { packageName: 'com.example.app', changed: true })
})

test('locked/secure 不进入 dedupeKey 之外的字段：同一状态重复上报 key 稳定', () => {
  const a = screen({ state: 'on', locked: true, secure: true })
  const b = screen({ state: 'on', locked: true, secure: true })
  assert.equal(a.dedupeKey, b.dedupeKey)
})
