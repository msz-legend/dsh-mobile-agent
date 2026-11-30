// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildFromDemonstration, pageFingerprint } from '../lib/demonstration-recorder.js'

const events = [
  { cap: 'launch_app', args: { package: 'com.app.market' } },
  { cap: 'get_ui_tree', args: {} },
  { cap: 'tap', args: { selector: { by: 'text', value: '搜索' }, matchIndex: 0 } },
  { cap: 'input_text', args: { text: '水杯', selector: { by: 'resourceId', value: 'search_input' } } },
]

test('DR1: build from demonstration → candidate recipe', () => {
  const r = buildFromDemonstration({ package: 'com.app.market', fingerprint: 'fp-home', events })
  assert.equal(r.ok, true)
  assert.equal(r.recipe.status, 'candidate')
  assert.equal(r.recipe.source, 'demonstration')
  assert.equal(r.recipe.steps.length, 4)
})

test('DR2: C2 sensitive page rejected (password)', () => {
  const r = buildFromDemonstration({ package: 'com.bank.app', pageText: '请输入支付密码', fingerprint: 'fp-x', events })
  assert.equal(r.ok, false)
  assert.match(r.error, /c2-blocked/)
})

test('DR3: blocked package rejected', () => {
  const r = buildFromDemonstration({ package: 'com.tencent.mm', fingerprint: 'fp-x', events })
  assert.equal(r.ok, false)
  assert.match(r.error, /c2-blocked/)
})

test('DR4: empty / invalid events rejected', () => {
  assert.equal(buildFromDemonstration({ package: 'a', events: [] }).ok, false)
  assert.equal(buildFromDemonstration({ package: 'a', events: [{ nope: 1 }] }).ok, false)
})

test('DR5: fingerprint stable, ignores text/values', () => {
  const tree1 = { class: 'android.widget.FrameLayout', children: [{ resourceId: 'btn_search', text: '搜索' }] }
  const tree2 = { class: 'android.widget.FrameLayout', children: [{ resourceId: 'btn_search', text: '购物车' }] }
  assert.equal(pageFingerprint(tree1), pageFingerprint(tree2))
  assert.match(pageFingerprint(tree1), /^fp-/)
  assert.notEqual(pageFingerprint(tree1), pageFingerprint({ class: 'android.widget.TextView' }))
})
