// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { matchRecipe, sameTarget } from '../lib/recipe-matcher.js'

const recipes = [
  { id: 'r1', status: 'verified', package: 'com.app.market', fingerprint: 'fp-home', steps: [{ cap: 'tap' }], updatedAt: 10, target: { package: 'com.app.market' } },
  { id: 'r2', status: 'candidate', package: 'com.app.market', fingerprint: 'fp-home', steps: [], updatedAt: 20 },
  { id: 'r3', status: 'verified', package: 'com.app.market', fingerprint: 'fp-search', steps: [], updatedAt: 30 },
]

test('RM1: only verified recipes, exact fingerprint', () => {
  const m = matchRecipe(recipes, { package: 'com.app.market', fingerprint: 'fp-home' })
  assert.equal(m.recipe.id, 'r1')
  assert.equal(m.targetLearned, true)
})

test('RM2: unknown fingerprint → no reuse', () => {
  assert.equal(matchRecipe(recipes, { package: 'com.app.market', fingerprint: 'fp-unknown' }), null)
})

test('RM3: candidate status not reused', () => {
  assert.equal(matchRecipe([recipes[1]], { package: 'com.app.market', fingerprint: 'fp-home' }), null)
})

test('RM4: different package → no match', () => {
  assert.equal(matchRecipe(recipes, { package: 'com.other', fingerprint: 'fp-home' }), null)
})

test('RM5: no fingerprint in ctx → no conservative reuse', () => {
  // 没有页面 fingerprint 时无法确认"已学固定页面"，保守不复用（交回探索/人工）
  assert.equal(matchRecipe(recipes, { package: 'com.app.market' }), null)
})

test('RM6: sameTarget checks fixed object', () => {
  assert.equal(sameTarget({ target: { package: 'com.app.market', page: 'home' } }, { package: 'com.app.market', page: 'home' }), true)
  assert.equal(sameTarget({ target: { package: 'com.app.market', page: 'home' } }, { package: 'com.app.market', page: 'detail' }), false)
  assert.equal(sameTarget({}, {}), false)
})
