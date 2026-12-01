// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { matchRecipe, sameTarget, pageSimilarity, SIMILARITY_THRESHOLD } from '../lib/recipe-matcher.js'

const sig = (fingerprint, resourceIds = [], ocrKeywords = []) => ({ fingerprint, resourceIds, ocrKeywords })

const recipes = [
  {
    id: 'r1', version: 2, status: 'verified', package: 'com.app.market',
    pageSignature: sig('fp-home', ['search_input', 'btn_search'], ['搜索', '购物']),
    elements: [{ role: 'text', selectors: [{ by: 'text', value: '搜索' }] }],
    steps: [{ cap: 'tap' }], updatedAt: 10, target: { package: 'com.app.market' },
  },
  { id: 'r2', version: 2, status: 'candidate', package: 'com.app.market', pageSignature: sig('fp-home'), steps: [], updatedAt: 20 },
  { id: 'r3', version: 2, status: 'verified', package: 'com.app.market', pageSignature: sig('fp-search'), steps: [], updatedAt: 30 },
]

test('RM1: only verified v2 recipes, exact fingerprint', () => {
  const m = matchRecipe(recipes, { package: 'com.app.market', fingerprint: 'fp-home' })
  assert.equal(m.recipe.id, 'r1')
  assert.equal(m.targetLearned, true)
  assert.equal(m.similar, false)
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

test('RM5: ctx.pageSignature.fingerprint accepted', () => {
  const m = matchRecipe(recipes, { package: 'com.app.market', pageSignature: sig('fp-home') })
  assert.equal(m.recipe.id, 'r1')
  assert.equal(m.targetLearned, true)
})

test('RM6: similar recall never marks targetLearned', () => {
  const m = matchRecipe(recipes, {
    package: 'com.app.market',
    fingerprint: 'fp-near-home',
    pageSignature: sig('fp-near-home', ['search_input', 'btn_search'], ['搜索', '购物']),
  })
  assert.ok(m)
  assert.equal(m.recipe.id, 'r1')
  assert.equal(m.similar, true)
  assert.equal(m.targetLearned, false)
  assert.ok(m.score >= SIMILARITY_THRESHOLD)
})

test('RM7: below threshold → null', () => {
  const m = matchRecipe(recipes, {
    package: 'com.app.market',
    fingerprint: 'fp-unrelated',
    pageSignature: sig('fp-unrelated', ['cart_total'], ['结算']),
  })
  assert.equal(m, null)
  assert.equal(pageSimilarity(recipes[0], { pageSignature: sig('x', ['cart_total'], ['结算']) }), 0)
})

test('RM8: v1 recipe is never matched', () => {
  const v1 = { ...recipes[0], version: 1, fingerprint: 'fp-home' }
  assert.equal(matchRecipe([v1], { package: 'com.app.market', fingerprint: 'fp-home' }), null)
})

test('RM9: sameTarget checks fixed object', () => {
  assert.equal(sameTarget({ target: { package: 'com.app.market', page: 'home' } }, { package: 'com.app.market', page: 'home' }), true)
  assert.equal(sameTarget({ target: { package: 'com.app.market', page: 'home' } }, { package: 'com.app.market', page: 'detail' }), false)
  assert.equal(sameTarget({}, {}), false)
})
