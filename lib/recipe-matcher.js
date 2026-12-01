// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * RecipeMatcher — 按 app 包名 + 页面 fingerprint 匹配已验证 v2 配方（Task 9）
 *
 * 配方来自 AppMemoryStore（本机 PC）。匹配须保守：
 *   - 只匹配 version===2 && status='verified' 的配方；
 *   - app 包名要一致；pageSignature.fingerprint 一致才算"已学固定对象/页面"（供 PhasePolicy 判断 targetLearned）；
 *   - fingerprint 不一致但 resourceIds/ocrKeywords 高度重合 → 只做相似召回（guidance），绝不臆断复用；
 *   - 相似度阈值以下 → 不匹配，交回探索/人工。
 */

/** 相似召回阈值：0.55（resourceIds 权重 0.6 / ocrKeywords 权重 0.4）。 */
export const SIMILARITY_THRESHOLD = 0.55

const asString = (v) => (typeof v === 'string' ? v : '')
const asArray = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '') : [])

const signatureOfRecipe = (recipe = {}) => {
  const sig = recipe.pageSignature && typeof recipe.pageSignature === 'object' && !Array.isArray(recipe.pageSignature)
    ? recipe.pageSignature
    : {}
  return {
    fingerprint: asString(sig.fingerprint) || asString(recipe.fingerprint),
    resourceIds: asArray(sig.resourceIds),
    ocrKeywords: asArray(sig.ocrKeywords),
  }
}

const signatureOfContext = (ctx = {}) => {
  const sig = ctx.pageSignature && typeof ctx.pageSignature === 'object' && !Array.isArray(ctx.pageSignature)
    ? ctx.pageSignature
    : {}
  return {
    fingerprint: asString(ctx.fingerprint) || asString(sig.fingerprint),
    resourceIds: asArray(sig.resourceIds),
    ocrKeywords: asArray(sig.ocrKeywords),
  }
}

const jaccard = (a = [], b = []) => {
  if (!a.length || !b.length) return 0
  const left = new Set(a)
  const right = new Set(b)
  let hit = 0
  for (const x of left) if (right.has(x)) hit += 1
  const union = new Set([...left, ...right]).size
  return union === 0 ? 0 : hit / union
}

/** 页面签名相似度：resourceIds 0.6 + ocrKeywords 0.4。 */
export const pageSimilarity = (recipe = {}, ctx = {}) => {
  const a = signatureOfRecipe(recipe)
  const b = signatureOfContext(ctx)
  return 0.6 * jaccard(a.resourceIds, b.resourceIds) + 0.4 * jaccard(a.ocrKeywords, b.ocrKeywords)
}

/** 找 v2 可复用配方；相似页面只返回 guidance，不允许自动复用。 */
export const matchRecipe = (recipes = [], ctx = {}) => {
  const pkg = String(ctx.package ?? '')
  if (!pkg) return null
  const ctxSig = signatureOfContext(ctx)
  const candidates = (Array.isArray(recipes) ? recipes : []).filter((r) => {
    if (r?.version !== 2) return false
    if (r?.status !== 'verified') return false
    if (String(r?.package ?? '') !== pkg) return false
    return true
  })
  if (candidates.length === 0) return null

  const exact = candidates
    .filter((r) => signatureOfRecipe(r).fingerprint && signatureOfRecipe(r).fingerprint === ctxSig.fingerprint)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0]
  if (exact) {
    return {
      recipe: exact,
      targetLearned: true,
      similar: false,
      score: 1,
      fixedTarget: exact.fixedTarget === true,
    }
  }

  // 精确指纹不一致：只做相似召回，且永远不标记 targetLearned。
  const scored = candidates
    .map((recipe) => ({ recipe, score: pageSimilarity(recipe, ctx) }))
    .filter((x) => x.score >= SIMILARITY_THRESHOLD)
    .sort((a, b) => b.score - a.score || (b.recipe.updatedAt ?? 0) - (a.recipe.updatedAt ?? 0))
  const best = scored[0]
  if (!best) return null
  return {
    recipe: best.recipe,
    targetLearned: false,
    similar: true,
    score: best.score,
    fixedTarget: best.recipe.fixedTarget === true,
  }
}

/** 判断配方目标对象是否与本次请求一致（执行期自动通过的前置）。 */
export const sameTarget = (recipe = {}, args = {}) => {
  const rFixed = recipe.target ?? {}
  const keys = Object.keys(rFixed)
  if (keys.length === 0) return false
  for (const k of keys) {
    if (JSON.stringify(rFixed[k]) !== JSON.stringify(args[k])) return false
  }
  return true
}
