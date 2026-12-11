#!/usr/bin/env node
// 一次性维护脚本：把 recipe_mxid84yq 与 skill oppo-clock-new-alarm 的开面板步
// 从「tap text=闹钟 + tap FAB 坐标」改为「tap FAB resourceId matchIndex 0」，
// 并保留其后的 settle wait_ui。原因：标题 text=闹钟 是零宽节点不可点击
// （ACTION_CLICK failed），resourceId+matchIndex0 实测可靠（2026-12-11）。
import { openHostStores } from '../lib/host-store.js'
import { repinSkillFingerprint } from '../lib/fingerprint-repin.js'

const { appMemory, skillStore } = await openHostStores()

const FAB_TAP = {
  cap: 'tap',
  args: { selector: { by: 'resourceId', value: 'com.coloros.alarmclock:id/coui_floating_button_main_fab', matchIndex: 0 } },
}

// ---- recipe ----
const recipes = await appMemory.listAll()
const recipe = recipes.find((r) => r && r.id === 'recipe_mxid84yq')
if (recipe === undefined) throw new Error('recipe_mxid84yq not found')
console.log('recipe steps before:', recipe.steps.map((s) => s.cap + ':' + JSON.stringify(s.args)).join('\n  '))
const recipeSettle = recipe.steps.find((s) => s.cap === 'wait_ui')
if (recipeSettle === undefined) throw new Error('settle step missing in recipe')
const newRecipeSteps = [FAB_TAP, recipeSettle, ...recipe.steps.filter((s) => s.cap === 'swipe' || (s.cap === 'tap' && typeof s.args?.x === 'number'))]
const updated = { ...recipe, steps: newRecipeSteps, updatedAt: Date.now() }
await appMemory.save(updated)
console.log(`recipe updated: ${newRecipeSteps.length} steps`)

// ---- skill ----
const skill = await skillStore.get('oppo-clock-new-alarm')
if (skill === null) throw new Error('skill oppo-clock-new-alarm not found')
console.log('skill steps before:', skill.plan.steps.map((s) => s.cap + ':' + JSON.stringify(s.args)).join('\n  '))
const skillSettle = skill.plan.steps.find((s) => s.cap === 'wait_ui')
if (skillSettle === undefined) throw new Error('settle step missing in skill')
const newSkillSteps = [FAB_TAP, skillSettle, ...skill.plan.steps.filter((s) => s.cap === 'swipe' || (s.cap === 'tap' && typeof s.args?.x === 'number'))]
const patched = {
  ...skill,
  plan: { ...skill.plan, steps: newSkillSteps, max_steps: newSkillSteps.length },
}
const saved = repinSkillFingerprint(patched, skill.pageSignature?.fingerprint ?? '')
if (!saved.ok) throw new Error(`validate failed: ${saved.error}`)
await skillStore.save(saved.skill)
console.log(`skill updated: ${newSkillSteps.length} steps, contentHash -> ${saved.skill.contentHash}`)
