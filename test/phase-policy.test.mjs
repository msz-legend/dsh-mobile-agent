// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { decideApproval, contextChanged } from '../lib/phase-policy.js'

test('A1: learning phase always manual, no auto-allow even if global true', () => {
  const d = decideApproval({ phase: 'learning', action: 'tap', autoAllowGlobal: true })
  assert.equal(d.requireManual, true)
  assert.equal(d.autoAllowOnTimeout, false)
  assert.equal(d.noAlways, true)
  assert.match(d.reason, /learning/)
})

test('A2: executing verified fixed target unchanged → auto-allow on timeout', () => {
  const d = decideApproval({ phase: 'executing', action: 'tap', fromVerifiedRecipe: true, targetLearned: true, contextUnchanged: true, autoAllowGlobal: true })
  assert.equal(d.requireManual, false)
  assert.equal(d.autoAllowOnTimeout, true)
  assert.equal(d.noAlways, true)
})

test('A3: executing but target not learned → manual', () => {
  const d = decideApproval({ phase: 'executing', action: 'tap', fromVerifiedRecipe: true, targetLearned: false, contextUnchanged: true, autoAllowGlobal: true })
  assert.equal(d.requireManual, true)
  assert.equal(d.autoAllowOnTimeout, false)
})

test('A4: executing but context changed → manual', () => {
  const d = decideApproval({ phase: 'executing', action: 'tap', fromVerifiedRecipe: true, targetLearned: true, contextUnchanged: false, autoAllowGlobal: true })
  assert.equal(d.requireManual, true)
  assert.match(d.reason, /context-changed/)
})

test('A5: C3 forbidden → no approval at all', () => {
  const d = decideApproval({ phase: 'executing', action: 'transfer', fromVerifiedRecipe: true, targetLearned: true, contextUnchanged: true })
  assert.equal(d.requireManual, true)
  assert.equal(d.autoAllowOnTimeout, false)
  assert.match(d.reason, /c3/)
})

test('A6: global auto-allow false disables even verified path', () => {
  const d = decideApproval({ phase: 'executing', action: 'tap', fromVerifiedRecipe: true, targetLearned: true, contextUnchanged: true, autoAllowGlobal: false })
  assert.equal(d.autoAllowOnTimeout, false)
  assert.equal(d.requireManual, false)
})

test('A7: contextChanged detects target/page/param change', () => {
  assert.equal(contextChanged({ package: 'a', page: 'p1' }, { package: 'a', page: 'p1' }), false)
  assert.equal(contextChanged({ package: 'a' }, { package: 'b' }), true)
  assert.equal(contextChanged({ page: 'p1' }, { page: 'p2' }), true)
  assert.equal(contextChanged({ number: '10086' }, { number: '10010' }), true)
})
