// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

import { chooseStrategy, uiTreeSufficient, allowUploadForPerception } from '../lib/perception-router.js'

const richTree = JSON.stringify({
  class: 'FrameLayout', children: [
    { class: 'Button', text: '打开', clickable: true, enabled: true },
    { class: 'EditText', text: '', clickable: true, enabled: true },
    { class: 'TextView', text: '标题', clickable: false, enabled: true },
    { class: 'ImageView', text: '', clickable: true, enabled: true },
  ],
})

test('P1: sufficient UI tree → ui_tree, no screenshot/upload', () => {
  const d = chooseStrategy({ uiTree: richTree, packageName: 'com.example.app', screenshotAuthorized: true, needBbox: true })
  assert.equal(d.strategy, 'ui_tree')
  assert.equal(d.c2Blocked, false)
})

test('P2: C2 blocked package → manual, c2Blocked, never vision', () => {
  const d = chooseStrategy({ uiTree: '', packageName: 'com.tencent.mm', screenshotAuthorized: true, needBbox: true, pageText: '聊天' })
  assert.equal(d.strategy, 'manual')
  assert.equal(d.c2Blocked, true)
})

test('P3: C2 blocked keyword on ordinary package → manual + c2Blocked', () => {
  const d = chooseStrategy({ uiTree: '', packageName: 'com.example.browser', pageText: '请输入密码', screenshotAuthorized: true, needBbox: true })
  assert.equal(d.strategy, 'manual')
  assert.equal(d.c2Blocked, true)
})

test('P4: insufficient tree + no authorization → manual (C4 no guess)', () => {
  const d = chooseStrategy({ uiTree: '{}', packageName: 'com.example.game', needBbox: true, screenshotAuthorized: false })
  assert.equal(d.strategy, 'manual')
  assert.equal(d.c2Blocked, false)
})

test('P5: insufficient tree + authorized + needBbox → vision', () => {
  const d = chooseStrategy({ uiTree: '{}', packageName: 'com.example.game', pageText: '游戏画面', screenshotAuthorized: true, needBbox: true })
  assert.equal(d.strategy, 'vision')
  assert.equal(d.c2Blocked, false)
})

test('P6: upload gate blocks vision when C2 page info flips blocked', () => {
  const d = chooseStrategy({ uiTree: '{}', packageName: 'com.example.game', screenshotAuthorized: true, needBbox: true })
  assert.equal(allowUploadForPerception(d, { packageName: 'com.example.game', pageText: '支付' }), false)
  assert.equal(allowUploadForPerception(d, { packageName: 'com.example.game', pageText: '游戏' }), true)
  assert.equal(allowUploadForPerception({ strategy: 'ui_tree' }, {}), false)
})

test('P7: uiTreeSufficient thresholds', () => {
  assert.equal(uiTreeSufficient(richTree), true)
  assert.equal(uiTreeSufficient('{}'), false)
  assert.equal(uiTreeSufficient(''), false)
})
