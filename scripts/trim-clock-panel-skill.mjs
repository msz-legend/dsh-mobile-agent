#!/usr/bin/env node
// 按 2026-12-11 真机 A/B 结论重构时钟 skill / recipe：
//   - 可复用能力 = 打开「新建闹钟」面板（FAB resourceId tap + settle wait_ui）
//   - 动态时间设定（拨轮 ±1 格/次的确定性手势）归 DSL/workflow 层按需计算，
//     固定录制的拨轮滑动只在演示时刻有效，留在 skill 里会误导（创建出执行时刻的默认闹钟）。
//   - 同时移除旧 FAB 坐标 tap（628,2326）——resourceId tap 已取代它，保留会在面板
//     打开后点到面板外的阴影区。
import { openHostStores } from '../lib/host-store.js'
import { repinSkillFingerprint } from '../lib/fingerprint-repin.js'

const { appMemory, skillStore } = await openHostStores()

const PANEL_OPEN_STEPS = [
  {
    cap: 'tap',
    args: { selector: { by: 'resourceId', value: 'com.coloros.alarmclock:id/coui_floating_button_main_fab', matchIndex: 0 } },
  },
  {
    cap: 'wait_ui',
    args: { selector: { by: 'resourceId', value: 'com.coloros.alarmclock:id/save', matchIndex: 0 }, timeoutMs: 5000 },
  },
]

const recipes = await appMemory.listAll()
const recipe = recipes.find((r) => r && r.id === 'recipe_mxid84yq')
if (recipe === undefined) throw new Error('recipe_mxid84yq not found')
await appMemory.save({ ...recipe, steps: PANEL_OPEN_STEPS, updatedAt: Date.now() })
console.log(`recipe trimmed -> ${PANEL_OPEN_STEPS.length} steps (panel-open only)`)

const skill = await skillStore.get('oppo-clock-new-alarm')
if (skill === null) throw new Error('skill oppo-clock-new-alarm not found')
const patched = {
  ...skill,
  description: '时钟：打开「新建闹钟」面板（FAB 点击 + settle 等待）。拨轮设时由 workflow 按执行时刻计算 delta 后以 swipe 步完成（每步 ±1 格，向下拨=减小）。',
  plan: { ...skill.plan, steps: PANEL_OPEN_STEPS, max_steps: PANEL_OPEN_STEPS.length },
}
const saved = repinSkillFingerprint(patched, skill.pageSignature?.fingerprint ?? '')
if (!saved.ok) throw new Error(`validate failed: ${saved.error}`)
await skillStore.save(saved.skill)
console.log(`skill trimmed -> ${PANEL_OPEN_STEPS.length} steps, contentHash -> ${saved.skill.contentHash}`)
