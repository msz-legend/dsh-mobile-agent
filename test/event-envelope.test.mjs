// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/personal-agent/event-envelope.js 的 screen_state 扩展用例：
 * 虚拟屏交还需要 App 随 screen_state 上报 `locked` / `secure` 两个布尔，
 * envelope 必须放行它们，同时保持 fail-closed：未知字段丢弃、非布尔删键。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeDeviceEvent, notificationContentPackages, summarizeTrigger } from '../lib/personal-agent/event-envelope.js'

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

test('顶层字段兼容：没有 payload 时按已知字段聚合，去重键仍然区分', () => {
  const first = normalizeDeviceEvent({ event: 'notification_posted', packageName: 'com.coloros.alarmclock', id: 'n1', titleHash: 'aaaaaaaa', state: 'posted' })
  const second = normalizeDeviceEvent({ event: 'notification_posted', packageName: 'com.coloros.alarmclock', id: 'n2', titleHash: 'bbbbbbbb', state: 'posted' })
  assert.equal(first.payload.packageName, 'com.coloros.alarmclock')
  assert.equal(first.payload.id, 'n1')
  assert.equal(first.payload.state, 'posted')
  assert.notEqual(first.dedupeKey, second.dedupeKey)
  // 平铺的 origin 同样阻止自触发。
  assert.equal(normalizeDeviceEvent({ event: 'notification_posted', origin: 'agent', packageName: 'x' }), null)
})

test('信封：电池、网络与敏感级正文剥离', () => {
  const battery = normalizeDeviceEvent({ event: 'battery_state', payload: { level: 120, plugged: true, charging: 'yes' } })
  assert.equal(battery.payload.level, 100)
  assert.equal(battery.payload.plugged, true)
  assert.equal('charging' in battery.payload, false)
  assert.equal(normalizeDeviceEvent({ event: 'battery_state', payload: { level: -5 } }).payload.level, 0)

  const network = normalizeDeviceEvent({ event: 'connectivity_state', payload: { connected: true, type: 'wifi' } })
  assert.deepEqual(network.payload, { connected: true, type: 'wifi' })
  assert.deepEqual(normalizeDeviceEvent({ event: 'connectivity_state', payload: { connected: 'yes' } }).payload, {})

  // 非法包名被丢弃。
  const badPkg = normalizeDeviceEvent({ event: 'foreground_app', payload: { packageName: 'Bad Package!' } })
  assert.equal('packageName' in badPkg.payload, false)

  // 敏感级即使来自正文白名单也不保留 title/text。
  const sensitive = normalizeDeviceEvent({
    event: 'notification_posted',
    privacyClass: 'sensitive',
    payload: { packageName: 'com.coloros.alarmclock', title: '起床', text: '07:30' },
  })
  assert.equal(sensitive.privacyClass, 'sensitive')
  assert.equal('title' in sensitive.payload, false)
  assert.equal('text' in sensitive.payload, false)

  // 正文白名单是只读导出的数组。
  assert.ok(notificationContentPackages().includes('com.coloros.alarmclock'))
})

test('summarizeTrigger 只带元数据，绝不带通知正文', () => {
  const env = normalizeDeviceEvent({
    event: 'notification_posted',
    packageName: 'com.coloros.alarmclock',
    state: 'posted',
    title: '7:30 起床',
    text: '闹钟响了',
  })
  assert.equal(summarizeTrigger(env), 'notification_posted · com.coloros.alarmclock · posted')
  assert.doesNotMatch(summarizeTrigger(env), /起床|闹钟响了/)

  assert.equal(summarizeTrigger({ event: 'webhook', payload: { kind: 'calendar' } }), 'webhook · kind=calendar')
  assert.equal(summarizeTrigger({ event: 'schedule', payload: { ruleId: 'rule-1' } }), 'schedule · rule=rule-1')
  assert.equal(summarizeTrigger(null), null)
})
