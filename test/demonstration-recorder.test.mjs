// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildFromDemonstration, pageFingerprint, buildPageSignature, pageSignature } from '../lib/demonstration-recorder.js'

const events = [
  { cap: 'launch_app', args: { package: 'com.app.market' } },
  { cap: 'get_ui_tree', args: {} },
  { cap: 'tap', args: { selector: { by: 'text', value: '搜索', matchIndex: 0 } } },
  { cap: 'input_text', args: { text: '水杯', selector: { by: 'resourceId', value: 'search_input' } } },
]

test('DR1: build from demonstration → v2 candidate recipe', () => {
  const r = buildFromDemonstration({
    package: 'com.app.market', intent: '搜索商品', fingerprint: 'fp-home', events,
  })
  assert.equal(r.ok, true)
  assert.equal(r.recipe.version, 2)
  assert.equal(r.recipe.status, 'candidate')
  assert.equal(r.recipe.source, 'demonstration')
  assert.equal(r.recipe.intent, '搜索商品')
  assert.equal(r.recipe.pageSignature.fingerprint, 'fp-home')
  assert.equal(r.recipe.steps.length, 4)
  assert.ok(r.recipe.elements.some((el) => el.selectors.some((s) => s.value === '搜索')))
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

test('DR5: pageFingerprint stable, ignores text/values', () => {
  const tree1 = { class: 'android.widget.FrameLayout', children: [{ resourceId: 'btn_search', text: '搜索' }] }
  const tree2 = { class: 'android.widget.FrameLayout', children: [{ resourceId: 'btn_search', text: '购物车' }] }
  assert.equal(pageFingerprint(tree1), pageFingerprint(tree2))
  assert.match(pageFingerprint(tree1), /^fp-/)
  assert.notEqual(pageFingerprint(tree1), pageFingerprint({ class: 'android.widget.TextView' }))
})

test('DR6: pageSignature extracts resourceIds/keywords and drops numeric/long/sensitive text', () => {
  const tree = {
    class: 'android.widget.LinearLayout',
    children: [
      { resourceId: 'btn_search', text: '搜索商品' },
      { resourceId: 'tv_123', text: '123456' },
      { resourceId: 'tv_long', text: 'x'.repeat(30) },
      { text: '支付密码' },
      { text: 'user@example.com' },
    ],
  }
  const sig = buildPageSignature(tree)
  assert.equal(pageSignature, buildPageSignature)
  assert.match(sig.fingerprint, /^fp-/)
  assert.ok(sig.resourceIds.includes('btn_search'))
  assert.ok(sig.ocrKeywords.includes('搜索商品'))
  assert.ok(!sig.ocrKeywords.some((k) => /^\d+$/u.test(k)))
  assert.ok(!sig.ocrKeywords.some((k) => k.length > 24))
  assert.ok(!sig.ocrKeywords.some((k) => /密码|@/u.test(k)))
})

test('DR7: swipe gesture enters steps as a normal cap', () => {
  const r = buildFromDemonstration({
    package: 'com.app.market',
    fingerprint: 'fp-home',
    events: [
      { cap: 'swipe', args: { direction: 'up', x1: 100, y1: 500, x2: 100, y2: 100 } },
      { cap: 'tap', args: { selector: { by: 'text', value: '搜索' } } },
    ],
  })
  assert.equal(r.ok, true)
  assert.equal(r.recipe.steps[0].cap, 'swipe')
  assert.equal(r.recipe.steps[0].args.direction, 'up')
})

test('DR8: event-level pageSignature is honored', () => {
  const r = buildFromDemonstration({
    package: 'com.app.market',
    events: [{
      cap: 'tap',
      args: { selector: { by: 'resourceId', value: 'btn_search' } },
      pageSignature: { fingerprint: 'fp-from-event', resourceIds: ['btn_search'], ocrKeywords: ['搜索'] },
    }],
  })
  assert.equal(r.ok, true)
  assert.equal(r.recipe.pageSignature.fingerprint, 'fp-from-event')
  assert.deepEqual(r.recipe.pageSignature.resourceIds, ['btn_search'])
})

test('DR9: sensitive args rejected before recording', () => {
  const r = buildFromDemonstration({
    package: 'com.app.market',
    events: [{ cap: 'input_text', args: { text: '密码 123456' } }],
  })
  assert.equal(r.ok, false)
  assert.match(r.error, /sensitive/)
})
