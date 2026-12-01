// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeRecipe } from '../lib/app-memory-store.js'
import { buildFromDemonstration } from '../lib/demonstration-recorder.js'
import { matchRecipe, SIMILARITY_THRESHOLD } from '../lib/recipe-matcher.js'
import { planStep } from '../lib/learning-orchestrator.js'

const signature = {
  fingerprint: 'fp-home',
  resourceIds: ['search_input', 'btn_search'],
  ocrKeywords: ['搜索', '商品'],
}

const verifiedRecipe = () => {
  const built = buildFromDemonstration({
    package: 'com.shop.market',
    intent: '搜索商品',
    pageSignature: signature,
    events: [
      { cap: 'tap', args: { selector: { by: 'resourceId', value: 'search_input' } } },
      { cap: 'input_text', args: { text: '水杯', selector: { by: 'resourceId', value: 'search_input' } } },
      { cap: 'swipe', args: { direction: 'up' } },
    ],
  })
  assert.equal(built.ok, true)
  return normalizeRecipe({ ...built.recipe, id: 'r-v2', status: 'verified' })
}

test('V2-1: recorder → normalize → exact reuse', () => {
  const recipe = verifiedRecipe()
  assert.ok(recipe)
  assert.equal(recipe.version, 2)
  assert.equal(recipe.steps.length, 3)
  assert.equal(recipe.steps[2].cap, 'swipe')
  const matched = matchRecipe([recipe], { package: 'com.shop.market', fingerprint: 'fp-home' })
  assert.equal(matched.targetLearned, true)
  const decision = planStep({
    profile: { uiTreeReadable: true },
    recipes: [recipe],
    package: 'com.shop.market',
    fingerprint: 'fp-home',
    action: 'tap',
    args: {},
  })
  assert.equal(decision.reason, 'reuse-verified-recipe')
})

test('V2-2: similar page gives guidance but never auto-reuse', () => {
  const recipe = verifiedRecipe()
  const matched = matchRecipe([recipe], {
    package: 'com.shop.market',
    fingerprint: 'fp-home-variant',
    pageSignature: { ...signature, fingerprint: 'fp-home-variant' },
  })
  assert.equal(matched.similar, true)
  assert.equal(matched.targetLearned, false)
  assert.ok(matched.score >= SIMILARITY_THRESHOLD)

  const decision = planStep({
    profile: { uiTreeReadable: true },
    recipes: [recipe],
    package: 'com.shop.market',
    fingerprint: 'fp-home-variant',
    pageSignature: { ...signature, fingerprint: 'fp-home-variant' },
    action: 'tap',
    args: {},
    uiTree: '{"class":"a","class":"b","class":"c","class":"d","clickable":true}',
    autoAllowGlobal: true,
  })
  assert.equal(decision.reason, 'similar-recipe-guidance')
  assert.equal(decision.guidance.recipeId, 'r-v2')
  assert.equal(decision.approval.requireManual, true)
  assert.equal(decision.steps, undefined)
})
