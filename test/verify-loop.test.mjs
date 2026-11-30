// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluate, confirmReobserve } from '../lib/verify-loop.js'

test('V1: UI tree changed → verified', () => {
  assert.equal(evaluate({ beforeTree: 'A', afterTree: 'B' }).status, 'verified')
})

test('V2: model claim only, no host evidence → uncertain (not model self-eval)', () => {
  const r = evaluate({ beforeTree: 'A', afterTree: 'A', modelClaimSuccess: true })
  assert.equal(r.status, 'uncertain')
  assert.match(r.reason, /model-claim/)
})

test('V3: host error → failed', () => {
  assert.equal(evaluate({ beforeTree: 'A', afterTree: 'B', errors: ['node_not_found'] }).status, 'failed')
})

test('V4: window changed → uncertain + needReobserve', () => {
  const r = evaluate({ beforeTree: 'A', afterTree: 'B', windowChanged: true })
  assert.equal(r.status, 'uncertain')
  assert.equal(r.needReobserve, true)
})

test('V5: fingerprint changed → verified', () => {
  assert.equal(evaluate({ beforeFingerprint: 'fp1', afterFingerprint: 'fp2' }).status, 'verified')
})

test('V6: reobserve confirms → verified; no change → failed', () => {
  assert.equal(confirmReobserve({ beforeTree: 'A', afterTree: 'B' }).status, 'verified')
  assert.equal(confirmReobserve({ beforeTree: 'A', afterTree: 'A' }).status, 'failed')
  assert.equal(confirmReobserve({ beforeTree: 'A', afterTree: 'B', errors: ['x'] }).status, 'failed')
})
