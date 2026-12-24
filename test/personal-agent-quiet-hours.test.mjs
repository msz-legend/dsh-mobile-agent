// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 免打扰时间窗（PRD M9-F2）：解析与本地时区判定，含跨午夜与边界。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseQuietHours, inQuietHours } from '../lib/personal-agent.js'

test('免打扰窗口：解析合法与非法值', () => {
  assert.deepEqual(parseQuietHours('23:00-07:00'), { from: '23:00', to: '07:00' })
  assert.deepEqual(parseQuietHours({ from: '12:30', to: '13:00' }), { from: '12:30', to: '13:00' })
  assert.equal(parseQuietHours('25:00-07:00'), null)
  assert.equal(parseQuietHours('07:60-08:00'), null)
  assert.equal(parseQuietHours('07:00-07:00'), null)
  assert.equal(parseQuietHours(''), null)
  assert.equal(parseQuietHours(null), null)
  assert.equal(parseQuietHours(42), null)
})

test('免打扰窗口：同日区间、跨午夜与边界', () => {
  const at = (hour, minute) => new Date(2026, 0, 1, hour, minute).getTime()
  const night = parseQuietHours('23:00-07:00')
  assert.equal(inQuietHours(night, at(23, 30)), true)
  assert.equal(inQuietHours(night, at(2, 0)), true)
  assert.equal(inQuietHours(night, at(7, 0)), false)
  assert.equal(inQuietHours(night, at(12, 0)), false)

  const noon = parseQuietHours('12:00-13:00')
  assert.equal(inQuietHours(noon, at(12, 0)), true)
  assert.equal(inQuietHours(noon, at(12, 59)), true)
  assert.equal(inQuietHours(noon, at(13, 0)), false)
  assert.equal(inQuietHours(null, at(12, 30)), false)
})
