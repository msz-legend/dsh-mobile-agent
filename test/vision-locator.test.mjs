// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { denormalizePoint, bboxCenter, isStale, locate } from '../lib/vision-locator.js'

test('VL1: 0-1000 point → pixel', () => {
  assert.deepEqual(denormalizePoint({ x: 500, y: 250, width: 1080, height: 2400 }), { x: 540, y: 600 })
})

test('VL2: 0-1 scale', () => {
  assert.deepEqual(denormalizePoint({ x: 0.5, y: 0.5, width: 1000, height: 2000, scale: '0-1' }), { x: 500, y: 1000 })
})

test('VL3: 0-999 scale + window offset', () => {
  const p = denormalizePoint({ x: 999, y: 0, width: 1000, height: 2000, scale: '0-999', left: 100, top: 50 })
  assert.equal(p.x, 1100) // clamp to right edge
  assert.equal(p.y, 50)
})

test('VL4: bbox center', () => {
  assert.deepEqual(bboxCenter([100, 200, 300, 400]), { x: 200, y: 300 })
  assert.throws(() => bboxCenter([1, 2, 3]))
})

test('VL5: stale on window change', () => {
  assert.equal(isStale({ pixelWidth: 1080, rotation: 0 }, { pixelWidth: 1080, rotation: 0 }), false)
  assert.equal(isStale({ rotation: 0 }, { rotation: 90 }), true)
  assert.equal(isStale({ pixelWidth: 1080 }, { pixelWidth: 720 }), true)
})

test('VL6: locate with bbox + capture context', () => {
  const ctx = { captureContext: { pixelWidth: 1080, pixelHeight: 2400, rotation: 0 }, currentContext: { rotation: 0 } }
  const r = locate({ bbox: [250, 500, 750, 1000], scale: '0-1000' }, ctx)
  assert.equal(r.stale, false)
  assert.deepEqual(r.point, { x: 540, y: 1800 })
})

test('VL7: locate stale → reshoot required', () => {
  const ctx = { captureContext: { rotation: 0, pixelWidth: 1080, pixelHeight: 2400 }, currentContext: { rotation: 90, pixelWidth: 1080, pixelHeight: 2400 } }
  const r = locate({ bbox: [500, 500, 500, 500] }, ctx)
  assert.equal(r.stale, true)
  assert.match(r.reason, /reshoot/)
})

test('VL8: invalid input rejected', () => {
  assert.throws(() => denormalizePoint({ x: 'a', y: 1, width: 100, height: 100 }))
})
