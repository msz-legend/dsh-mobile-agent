// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 把已验证 Recipe 迁移为 Skill 候选。
 *
 * 迁移是显式的、确定性的：不调用模型，只做字段映射与文本占位符化。
 * 具体用户输入文本不会被写进 Skill；它们变为 $varName 并由调用方注入。
 */
import { validateSkill } from './skill-store.js'

const LOCATOR_KEYS = new Set(['by', 'value', 'resourceId', 'activity', 'fingerprint', 'packageName', 'package'])
const TEXT_KEYS = new Set(['text', 'message', 'title', 'body', 'content'])

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/**
 * 将 args 中的自由文本替换为 $varName。
 * 保留元素定位字段（selector/resourceId/by/value 等）以避免破坏点选。
 */
export function extractVariablesFromArgs(args, { prefix = 'input' } = {}) {
  const variables = []
  const byOriginal = new Map()

  const walk = (value, parentKey = '') => {
    if (Array.isArray(value)) return value.map((item) => walk(item, parentKey))
    if (!isPlainObject(value)) {
      if (typeof value === 'string' && TEXT_KEYS.has(parentKey) && value.trim() !== '' && !value.startsWith('$')) {
        if (!byOriginal.has(value)) {
          const name = `${prefix}_${variables.length + 1}`
          byOriginal.set(value, name)
          variables.push({ name, source: 'caller', required: true, maxLength: 2000 })
        }
        return `$${byOriginal.get(value)}`
      }
      return value
    }
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (LOCATOR_KEYS.has(key) && parentKey === 'selector') {
        out[key] = item
        continue
      }
      out[key] = walk(item, key)
    }
    return out
  }

  return { args: walk(args), variables }
}

/** Recipe v2 + verified → Skill candidate。返回 {ok, skill?, error?}。 */
export function skillFromRecipe(recipe, { description, preconditions, id, now = Date.now } = {}) {
  if (!recipe || recipe.version !== 2 || recipe.status !== 'verified') {
    return { ok: false, error: 'only verified Recipe v2 can migrate to Skill' }
  }
  if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
    return { ok: false, error: 'recipe has no steps' }
  }

  const allVariables = []
  const steps = []
  for (const step of recipe.steps) {
    const extracted = extractVariablesFromArgs(step.args ?? {})
    for (const variable of extracted.variables) {
      if (!allVariables.some((item) => item.name === variable.name)) allVariables.push(variable)
    }
    steps.push({ cap: step.cap, args: extracted.args })
  }

  const raw = {
    id: typeof id === 'string' && id !== '' ? id : `skill_${recipe.id}`,
    version: 1,
    status: 'candidate',
    description: typeof description === 'string' && description.trim() !== ''
      ? description.trim()
      : `Replay learned flow for ${recipe.package}: ${recipe.intent || 'unnamed intent'}`,
    package: recipe.package,
    pageSignature: recipe.pageSignature ?? {},
    preconditions: Array.isArray(preconditions) ? preconditions : [{ type: 'screen_state', value: 'on' }],
    variables: allVariables,
    plan: {
      intent: recipe.intent || `replay ${recipe.id}`,
      steps,
      on_failure: 'stop_and_report',
      max_steps: Math.max(steps.length, 1),
    },
    sourceRecipeId: recipe.id,
    createdAt: now,
    updatedAt: now,
    verificationNote: 'migrated from verified Recipe; requires explicit Skill verification before replay',
  }
  return validateSkill(raw)
}
