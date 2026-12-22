// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import { ERROR_COPY, friendlyError } from '../lib/errcode.js'

// C-13：高频内部错误码必须带双语可行动文案；客户端只负责展示。
{
  const required = [
    'loopback-only',
    'binding-unavailable',
    'binding-password-length',
    'sakura-token-required',
    'device_offline',
  ]
  for (const code of required) {
    const copy = ERROR_COPY[code]
    assert.ok(copy, `missing ERROR_COPY for ${code}`)
    assert.equal(typeof copy.zh, 'string', `${code}.zh`)
    assert.ok(copy.zh.length >= 6, `${code}.zh must be actionable copy, not a stub`)
    assert.equal(typeof copy.en, 'string', `${code}.en`)
    assert.ok(copy.en.length >= 10, `${code}.en must be actionable copy, not a stub`)
  }
  test('C-13: five high-frequency error codes have bilingual friendly copy', () => {
    assert.deepEqual(Object.keys(friendlyError('loopback-only')), ['zh', 'en'])
  })
}

test('C-13: friendlyError returns undefined for unknown codes (no fake copy)', () => {
  assert.equal(friendlyError('no-such-code'), undefined)
  assert.equal(friendlyError(undefined), undefined)
})

// C-13：路由与控制平面的错误响应真正带上 friendly 字段（静态接线检查）。
{
  const routesText = fs.readFileSync(new URL('../lib/routes.js', import.meta.url), 'utf8')
  const controlText = fs.readFileSync(new URL('../lib/control-plane.js', import.meta.url), 'utf8')
  const controlDir = fs.readdirSync(new URL('../lib', import.meta.url))
  assert.ok(controlDir.includes('errcode.js'), 'lib/errcode.js exists')
  test('C-13: routes.js wires jsonError with friendly for required codes', () => {
    assert.match(routesText, /jsonError\(res, 403, 'loopback-only'\)/)
    assert.match(routesText, /jsonError\(res, 503, 'binding-unavailable'\)/)
    assert.match(routesText, /jsonError\(res, 400, 'binding-password-length'\)/)
    assert.match(routesText, /jsonError\(res, 400, 'sakura-token-required'\)/)
  })
  test('C-13: control-plane device_offline errors carry friendly copy', () => {
    assert.ok((controlText.match(/offlineError\(/g) ?? []).length >= 5, 'all device_offline sites route through offlineError')
    assert.match(controlText, /friendlyError\('device_offline'\)/)
  })
}
