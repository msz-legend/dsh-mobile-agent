// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { planStep, finalizeLearning } from '../lib/learning-orchestrator.js'
import { SIMILARITY_THRESHOLD } from '../lib/recipe-matcher.js'

const profile = { screenshot: false, uiTreeReadable: true }
const v2Sig = (fingerprint, resourceIds = [], ocrKeywords = []) => ({ fingerprint, resourceIds, ocrKeywords })
const sufficientUiTree = '{"class":"a","class":"b","class":"c","class":"d","clickable":true}'

test('LO1: C3 forbidden action not executed even with verified recipe', () => {
  const recipes = [{ id: 'r', version: 2, status: 'verified', package: 'com.app', pageSignature: v2Sig('fp'), steps: [], target: {} }]
  const d = planStep({ profile, recipes, package: 'com.app', fingerprint: 'fp', action: 'transfer', args: {} })
  assert.equal(d.execute, false)
  assert.match(d.reason, /c3/)
})

test('LO2: C2 blocked package not executed', () => {
  const d = planStep({ profile, recipes: [], package: 'com.tencent.mm', fingerprint: 'fp', action: 'tap', args: {} })
  assert.equal(d.execute, false)
  assert.match(d.reason, /c2-page-blocked/)
})

test('LO3: C2 blocked page keyword not executed', () => {
  const d = planStep({ profile, recipes: [], package: 'com.app.market', pageText: '请输入支付密码', fingerprint: 'fp', action: 'tap', args: {} })
  assert.equal(d.execute, false)
  assert.match(d.reason, /c2-page-blocked/)
})

test('LO4: verified recipe + fixed target unchanged → reuse + auto-allow', () => {
  const recipes = [{
    id: 'r1', version: 2, status: 'verified', package: 'com.app.market', pageSignature: v2Sig('fp-home'),
    steps: [{ cap: 'tap', args: {} }], target: { page: 'home' }, updatedAt: 1,
  }]
  const d = planStep({
    profile, recipes, package: 'com.app.market', fingerprint: 'fp-home',
    action: 'tap', args: { page: 'home' }, autoAllowGlobal: true,
  })
  assert.equal(d.execute, true)
  assert.equal(d.reason, 'reuse-verified-recipe')
  assert.equal(d.approval.autoAllowOnTimeout, true)
  assert.equal(d.approval.requireManual, false)
})

test('LO5: no recipe → learning phase forces manual', () => {
  const d = planStep({
    profile, recipes: [], package: 'com.app.market', fingerprint: 'fp-home',
    action: 'tap', args: {}, uiTree: sufficientUiTree, autoAllowGlobal: true,
  })
  assert.equal(d.execute, true)
  assert.equal(d.reason, 'explore-with-ui-tree')
  assert.equal(d.approval.requireManual, true)
  assert.equal(d.approval.autoAllowOnTimeout, false)
})

test('LO6: finalize promotes only on verified host evidence', () => {
  assert.equal(finalizeLearning({ beforeTree: 'A', afterTree: 'B' }, { status: 'candidate' }).promote, true)
  assert.equal(finalizeLearning({ beforeTree: 'A', afterTree: 'A' }, { status: 'candidate' }).promote, false)
  assert.equal(finalizeLearning({ windowChanged: true }, { status: 'candidate' }).needReobserve, true)
})

test('LO7: similar recipe → guidance only, still learning with forced manual approval', () => {
  const recipes = [{
    id: 'r-sim', version: 2, status: 'verified', package: 'com.app.market',
    pageSignature: v2Sig('fp-home', ['search_input', 'btn_search'], ['搜索', '购物']),
    elements: [{ role: 'text', selectors: [{ by: 'text', value: '搜索' }] }],
    steps: [{ cap: 'tap', args: { selector: { by: 'text', value: '搜索' } } }],
    target: { page: 'home' },
  }]
  const d = planStep({
    profile, recipes, package: 'com.app.market', fingerprint: 'fp-near-home',
    pageSignature: v2Sig('fp-near-home', ['search_input', 'btn_search'], ['搜索', '购物']),
    action: 'tap', args: { page: 'detail' }, uiTree: sufficientUiTree, autoAllowGlobal: true,
  })
  assert.equal(d.execute, true)
  assert.equal(d.reason, 'similar-recipe-guidance')
  assert.equal(d.strategy, 'ui_tree')
  assert.equal(d.recipeId, 'r-sim')
  assert.equal(d.guidance.recipeId, 'r-sim')
  assert.ok(d.guidance.score >= SIMILARITY_THRESHOLD)
  assert.equal(d.guidance.elements.length, 1)
  assert.equal(d.steps, undefined, 'similar recipe must not be reused as steps')
  assert.equal(d.approval.requireManual, true)
  assert.equal(d.approval.autoAllowOnTimeout, false)
})
