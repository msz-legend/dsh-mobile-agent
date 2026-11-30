// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * RecipeMatcher — 按 app 包名 + 页面 fingerprint 匹配已验证配方（Task 9）
 *
 * 配方来自 AppMemoryStore（本机 PC）。匹配须保守：
 *   - 只匹配 status='verified' 的配方；
 *   - app 包名要一致；页面 fingerprint 一致才算"已学固定对象/页面"（供 PhasePolicy 判断 targetLearned）；
 *   - fingerprint 不一致 → 不匹配，交回探索/人工，绝不臆断复用。
 */

/** 找可复用配方：返回最佳匹配或 null。 */
export const matchRecipe = (recipes = [], ctx = {}) => {
  const pkg = String(ctx.package ?? '')
  const fp = String(ctx.fingerprint ?? '')
  if (!pkg) return null
  const candidates = recipes.filter((r) => {
    if (r?.status !== 'verified') return false
    if (String(r?.package ?? '') !== pkg) return false
    // 有 fingerprint 的配方必须 fingerprint 一致；无 fp 的旧配方只按包名，保守标记 needsReview
    if (r.fingerprint && String(r.fingerprint) !== fp) return false
    return true
  })
  if (candidates.length === 0) return null
  // 优先 fingerprint 精确匹配，其次最近使用（updatedAt 大）
  candidates.sort((a, b) => {
    const af = a.fingerprint && String(a.fingerprint) === fp ? 1 : 0
    const bf = b.fingerprint && String(b.fingerprint) === fp ? 1 : 0
    if (af !== bf) return bf - af
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
  const best = candidates[0]
  return {
    recipe: best,
    targetLearned: Boolean(best.fingerprint && String(best.fingerprint) === fp),
    fixedTarget: best.fixedTarget === true,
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
