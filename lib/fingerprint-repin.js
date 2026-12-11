// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 指纹重 pin（决策 E / CLI repin-fingerprint 的核心）。
 *
 * 指纹 mismatch 时设备端报 actual=<fp> nodes=<n>（SkillReplayPrecheck.kt）。
 * 重 pin = 把 recipe/skill 的 pageSignature.fingerprint 更新为实测值并重算
 * contentHash。skill 走 validateSkill 重新校验（内部重算 hash），保证任何
 * 改动后 fail-closed 的严格匹配链路仍然成立。
 */
import { validateSkill, skillContentHash } from './skill-store.js'

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== ''

/** 更新 Recipe v2 的指纹；输入不合法返回 null。 */
export function repinRecipeFingerprint(recipe, fingerprint, now = Date.now()) {
  if (recipe === null || typeof recipe !== 'object' || Array.isArray(recipe)) return null
  if (!isNonEmptyString(fingerprint)) return null
  if (recipe.version !== 2) return null
  if (!isNonEmptyString(recipe.id)) return null
  return {
    ...recipe,
    pageSignature: {
      ...(recipe.pageSignature ?? {}),
      fingerprint: fingerprint.trim(),
    },
    updatedAt: Number.isFinite(now) ? now : Date.now(),
  }
}

/** 更新 Skill 的指纹；经 validateSkill 全量重校验并重算 contentHash。 */
export function repinSkillFingerprint(skill, fingerprint, now = Date.now()) {
  if (skill === null || typeof skill !== 'object' || Array.isArray(skill)) {
    return { ok: false, error: 'skill must be an object' }
  }
  if (!isNonEmptyString(fingerprint)) return { ok: false, error: 'fingerprint must be a non-empty string' }
  const next = {
    ...skill,
    pageSignature: {
      ...(skill.pageSignature ?? {}),
      fingerprint: fingerprint.trim(),
    },
    updatedAt: Number.isFinite(now) ? now : Date.now(),
  }
  const checked = validateSkill(next)
  if (!checked.ok) return checked
  // 双保险：validateSkill 已重算 contentHash，这里再断言一致性。
  if (checked.skill.contentHash !== skillContentHash(checked.skill)) {
    return { ok: false, error: 'internal: contentHash drift after revalidation' }
  }
  return { ok: true, skill: checked.skill }
}
