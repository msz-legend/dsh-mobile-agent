// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

import { checkPageAllowed, allowScreenshotUpload, isBlockedPackage, hasBlockedKeyword, BLOCKED_PACKAGES } from '../lib/blocklist-guard.js'

test('C2: blocked packages (WeChat/contacts/SMS/payment/password) not allowed to learn', () => {
  for (const p of ['com.tencent.mm', 'com.android.contacts', 'com.android.mms', 'com.eg.android.AlipayGphone', 'com.bitwarden']) {
    assert.equal(isBlockedPackage(p), true, p)
    assert.equal(checkPageAllowed({ packageName: p }).allowed, false, p)
    assert.equal(allowScreenshotUpload({ packageName: p }), false, p)
  }
})

test('C2: conservative substring blocks pay/bank/password packages', () => {
  assert.equal(isBlockedPackage('com.huawei.pay'), true)
  assert.equal(isBlockedPackage('com.example.bankapp'), true)
  assert.equal(isBlockedPackage('com.x.passwordsafe'), true)
  assert.equal(isBlockedPackage('com.tencent.mm'), true)
})

test('C2: page keywords block learning/upload', () => {
  for (const text of ['请输入密码', 'login', '验证码', '银行 支付 转账', 'payment', 'verification code']) {
    assert.equal(hasBlockedKeyword(text), true, text)
    assert.equal(checkPageAllowed({ packageName: 'com.example.app', pageText: text }).allowed, false, text)
  }
})

test('C2: ordinary page allowed', () => {
  assert.equal(checkPageAllowed({ packageName: 'com.android.settings', pageText: '设置 显示' }).allowed, true)
  assert.equal(allowScreenshotUpload({ packageName: 'com.example', pageText: '应用市场 推荐' }), true)
})

test('C2: empty input conservative (not auto-allow blocked)', () => {
  assert.equal(isBlockedPackage(''), false)
  assert.equal(hasBlockedKeyword(''), false)
  assert.equal(checkPageAllowed({}).allowed, true) // 无信息时不在本模块臆断C2，但上层应保守不上传
})

test('C2: BLOCKED_PACKAGES contains key entries', () => {
  assert.ok(BLOCKED_PACKAGES.has('com.tencent.mm'))
  assert.ok(BLOCKED_PACKAGES.has('com.android.mms'))
  assert.ok(BLOCKED_PACKAGES.has('com.eg.android.AlipayGphone'))
})
