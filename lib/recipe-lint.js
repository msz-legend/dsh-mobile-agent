// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Recipe/Skill 存储静态检查（CLI lint-recipes 的核心）。
 *
 * 只做结构/一致性检查，不触网、不改文件：
 *   - recipes：v2 形状、指纹非空、cap 已知、C3 禁步、时间戳、重复 id；
 *   - skills  ：validateSkill 全量校验、存量 contentHash 与重算值一致、
 *               sourceRecipeId 可溯源、指纹是否描述性文本（警告）。
 */
import { RECIPE_VERSION } from './app-memory-store.js'
import { validateSkill, skillContentHash, SKILL_BLOCKED_CAPS } from './skill-store.js'
import { PHONE_RISK_BY_CAP } from './phone-plan-schema.js'
import { FLOW_BLOCKED_CAPS } from './flow-runner.js'

const STATUSES = new Set(['candidate', 'verified', 'uncertain', 'failed'])
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

/** 描述性指纹（录制时手写的句子）不是设备端 page-signature-v1 的输出形态。 */
const isLikelyDeviceFingerprint = (fp) => isNonEmptyString(fp) && (fp.startsWith('fp-') || fp.startsWith('anchor:'))

export function lintRecipe(recipe, { seenIds = new Set() } = {}) {
  const issues = []
  const add = (level, field, message) => issues.push({ level, id: recipe?.id ?? '(unknown)', field, message })
  if (recipe === null || typeof recipe !== 'object' || Array.isArray(recipe)) {
    issues.push({ level: 'error', id: '(unknown)', field: '(root)', message: 'recipe must be an object' })
    return issues
  }
  if (recipe.version !== RECIPE_VERSION) add('error', 'version', `expected ${RECIPE_VERSION}, got ${recipe.version}`)
  if (!isNonEmptyString(recipe.id)) add('error', 'id', 'id must be a non-empty string')
  else if (seenIds.has(recipe.id)) add('error', 'id', `duplicate recipe id: ${recipe.id}`)
  else seenIds.add(recipe.id)
  if (!isNonEmptyString(recipe.package)) add('error', 'package', 'package must be a non-empty string')
  if (!isNonEmptyString(recipe.intent)) add('warning', 'intent', 'intent is empty')
  const sig = recipe.pageSignature
  if (sig === null || typeof sig !== 'object' || Array.isArray(sig)) {
    add('error', 'pageSignature', 'pageSignature must be an object')
  } else if (!isNonEmptyString(sig.fingerprint)) {
    add('error', 'pageSignature.fingerprint', 'fingerprint must be a non-empty string')
  } else if (!isLikelyDeviceFingerprint(sig.fingerprint)) {
    add('warning', 'pageSignature.fingerprint', `descriptive fingerprint (not fp-*/anchor:): ${sig.fingerprint}`)
  }
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
    add('error', 'steps', 'steps must be a non-empty array')
  } else {
    recipe.steps.forEach((step, index) => {
      if (step === null || typeof step !== 'object' || Array.isArray(step)) {
        add('error', `steps[${index}]`, 'step must be an object')
        return
      }
      if (!PHONE_RISK_BY_CAP[step.cap]) add('error', `steps[${index}].cap`, `unknown cap: ${step.cap}`)
      if (FLOW_BLOCKED_CAPS.includes(step.cap) || SKILL_BLOCKED_CAPS.includes(step.cap)) {
        add('error', `steps[${index}].cap`, `blocked cap by standing policy: ${step.cap}`)
      }
      if (step.args !== undefined && (step.args === null || typeof step.args !== 'object' || Array.isArray(step.args))) {
        add('error', `steps[${index}].args`, 'args must be an object when present')
      }
    })
  }
  if (!STATUSES.has(recipe.status)) add('error', 'status', `status must be one of ${[...STATUSES].join('/')}: ${recipe.status}`)
  if (!Number.isFinite(recipe.createdAt)) add('warning', 'createdAt', 'createdAt is not a finite number')
  if (!Number.isFinite(recipe.updatedAt)) add('warning', 'updatedAt', 'updatedAt is not a finite number')
  else if (Number.isFinite(recipe.createdAt) && recipe.updatedAt < recipe.createdAt) {
    add('warning', 'updatedAt', 'updatedAt earlier than createdAt')
  }
  return issues
}

export function lintSkill(skill, { recipeIds = new Set() } = {}) {
  const issues = []
  const add = (level, field, message) => issues.push({ level, id: skill?.id ?? '(unknown)', field, message })
  if (skill === null || typeof skill !== 'object' || Array.isArray(skill)) {
    issues.push({ level: 'error', id: '(unknown)', field: '(root)', message: 'skill must be an object' })
    return issues
  }
  const checked = validateSkill(skill)
  if (!checked.ok) {
    add('error', '(validateSkill)', checked.error)
    return issues
  }
  // validateSkill 会重算 hash；这里校验的是"存量 hash 与存量内容是否一致"。
  const recomputed = skillContentHash(skill)
  if (skill.contentHash !== recomputed) {
    add('error', 'contentHash', `stored hash drifts from content (stored ${skill.contentHash}, recomputed ${recomputed})`)
  }
  const fp = skill.pageSignature?.fingerprint
  if (!isLikelyDeviceFingerprint(fp)) add('warning', 'pageSignature.fingerprint', `descriptive fingerprint (not fp-*/anchor:): ${fp}`)
  if (typeof skill.sourceRecipeId === 'string' && skill.sourceRecipeId !== '' && !recipeIds.has(skill.sourceRecipeId)) {
    add('warning', 'sourceRecipeId', `source recipe not found in recipes store: ${skill.sourceRecipeId}`)
  }
  return issues
}

/** 整体检查；返回 {errors, warnings}（含 file 字段便于 CLI 定位）。 */
export function lintStores({ recipes, skills } = {}) {
  const errors = []
  const warnings = []
  const seenIds = new Set()
  const recipeIds = new Set()
  for (const recipe of Array.isArray(recipes) ? recipes : []) {
    if (recipe && typeof recipe.id === 'string') recipeIds.add(recipe.id)
  }
  for (const recipe of Array.isArray(recipes) ? recipes : []) {
    for (const issue of lintRecipe(recipe, { seenIds })) {
      const row = { file: 'recipes.json', ...issue }
      ;(issue.level === 'error' ? errors : warnings).push(row)
    }
  }
  for (const skill of Array.isArray(skills) ? skills : []) {
    for (const issue of lintSkill(skill, { recipeIds })) {
      const row = { file: 'skills.json', ...issue }
      ;(issue.level === 'error' ? errors : warnings).push(row)
    }
  }
  return { errors, warnings }
}
