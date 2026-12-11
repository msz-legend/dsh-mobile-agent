// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// 纯核心单测：坐标换算 / 指纹重 pin / settle 注入 / 存储静态检查 / DSL 编译。
import test from 'node:test'
import assert from 'node:assert/strict'
import { KNOWN_SPACES, convertPoint, convertRect, convertPointBetweenSpaces } from '../lib/coord-space.js'
import { repinRecipeFingerprint, repinSkillFingerprint } from '../lib/fingerprint-repin.js'
import { injectSettleStep, DEFAULT_SETTLE_TIMEOUT_MS } from '../lib/settle-inject.js'
import { lintStores, lintRecipe, lintSkill } from '../lib/recipe-lint.js'
import { compileWorkflow, compileWorkflowText } from '../lib/dsl-compiler.js'
import { validateSkill } from '../lib/skill-store.js'

const makeSkill = (overrides = {}) => {
  const base = {
    id: 'test-skill',
    version: 1,
    description: 'Test skill for unit coverage',
    package: 'com.example.app',
    pageSignature: { fingerprint: 'fp-abc123' },
    preconditions: [],
    variables: [{ name: 'input_1', type: 'number', required: true, min: 0, max: 2359 }],
    plan: {
      intent: 'test intent',
      on_failure: 'stop_and_report',
      max_steps: 2,
      steps: [
        { cap: 'tap', args: { x: 500, y: '$input_1' } },
        { cap: 'wait_ui', args: { selector: { by: 'resourceId', value: 'com.example.app:id/save', matchIndex: 0 }, timeoutMs: 5000 } },
      ],
    },
    status: 'verified',
  }
  const checked = validateSkill({ ...base, ...overrides })
  assert.equal(checked.ok, true, `fixture skill invalid: ${checked.error ?? ''}`)
  return checked.skill
}

// ---------- coord-space ----------

test('coord-space: ui-tree 1256x2760 → screenshot 1080x2373 换算', () => {
  const spaces = { 'ui-tree': { width: 1256, height: 2760 }, screenshot: { width: 1080, height: 2373 } }
  const out = convertPointBetweenSpaces({ x: 1087, y: 1763 }, { from: 'screenshot', to: 'ui-tree', spaces })
  assert.deepEqual(out, { x: Math.round((1087 * 1256) / 1080), y: Math.round((1763 * 2760) / 2373) })
})

test('coord-space: convertPoint 往返一致性与四舍五入', () => {
  const from = { width: 1256, height: 2760 }
  const to = { width: 1080, height: 2373 }
  const p = { x: 600, y: 1400 }
  const mid = convertPoint(p, from, to)
  const back = convertPoint(mid, to, from)
  assert.ok(Math.abs(back.x - p.x) <= 1 && Math.abs(back.y - p.y) <= 1, `roundtrip drift too large: ${JSON.stringify(back)}`)
})

test('coord-space: convertRect 尺寸等比缩放且最小为 1', () => {
  const rect = { x: 100, y: 200, width: 100, height: 50 }
  const out = convertRect(rect, { width: 1000, height: 1000 }, { width: 500, height: 500 })
  assert.deepEqual(out, { x: 50, y: 100, width: 50, height: 25 })
  const tiny = convertRect({ x: 0, y: 0, width: 1, height: 1 }, { width: 1000, height: 1000 }, { width: 100, height: 100 })
  assert.deepEqual(tiny, { x: 0, y: 0, width: 1, height: 1 })
})

test('coord-space: 非法输入抛错且未知空间名报错', () => {
  assert.throws(() => convertPoint({ x: 'a', y: 1 }, { width: 10, height: 10 }, { width: 10, height: 10 }))
  assert.throws(() => convertPointBetweenSpaces({ x: 1, y: 1 }, { from: 'nope', to: 'ui-tree' }))
  assert.equal(KNOWN_SPACES['ui-tree'].width, 1256)
  assert.equal(KNOWN_SPACES.screenshot.height, 2373)
})

// ---------- fingerprint-repin ----------

test('repin: recipe 指纹更新为实测值并刷新 updatedAt', () => {
  const recipe = {
    version: 2,
    id: 'recipe_x',
    package: 'com.example.app',
    intent: 'demo',
    pageSignature: { fingerprint: 'stale descriptive text' },
    steps: [{ cap: 'tap', args: { x: 1, y: 2 } }],
    status: 'verified',
    createdAt: 1000,
    updatedAt: 1000,
  }
  const updated = repinRecipeFingerprint(recipe, 'fp-new9', 2000)
  assert.equal(updated.pageSignature.fingerprint, 'fp-new9')
  assert.equal(updated.updatedAt, 2000)
  assert.equal(updated.id, 'recipe_x')
  assert.equal(repinRecipeFingerprint(recipe, '  '), null)
  assert.equal(repinRecipeFingerprint({ version: 1, id: 'x' }, 'fp-x'), null)
})

test('repin: skill 走 validateSkill 重算 contentHash 且严格匹配可用新指纹', () => {
  const skill = makeSkill()
  const oldHash = skill.contentHash
  const result = repinSkillFingerprint(skill, 'fp-device77', 5000)
  assert.equal(result.ok, true)
  assert.equal(result.skill.pageSignature.fingerprint, 'fp-device77')
  assert.notEqual(result.skill.contentHash, oldHash)
  assert.equal(result.skill.updatedAt, 5000)
  const bad = repinSkillFingerprint(skill, '')
  assert.equal(bad.ok, false)
})

// ---------- settle-inject ----------

const baseSteps = [
  { cap: 'tap', args: { x: 628, y: 2492 } },
  { cap: 'swipe', args: { fromX: 628, fromY: 1600, toX: 628, toY: 1300 } },
  { cap: 'tap', args: { x: 628, y: 2500 } },
]

test('settle: 在 afterIndex 后插入 wait_ui 步且不改原数组', () => {
  const result = injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'resourceId', value: 'com.coloros.alarmclock:id/save' } })
  assert.equal(result.ok, true)
  assert.equal(result.insertedAt, 1)
  assert.equal(result.steps.length, 4)
  assert.deepEqual(result.steps[1], {
    cap: 'wait_ui',
    args: { selector: { by: 'resourceId', value: 'com.coloros.alarmclock:id/save', matchIndex: 0 }, timeoutMs: DEFAULT_SETTLE_TIMEOUT_MS },
  })
  assert.equal(baseSteps.length, 3, 'input array must stay untouched')
})

test('settle: fail-closed 拒绝非法参数', () => {
  assert.equal(injectSettleStep([], { afterIndex: 0, selector: { by: 'text', value: 'x' } }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 3, selector: { by: 'text', value: 'x' } }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'class', value: 'x' } }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'text', value: '' } }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'text', value: 'x' }, timeoutMs: 0 }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'text', value: 'x' }, timeoutMs: 90_000 }).ok, false)
  assert.equal(injectSettleStep(baseSteps, { afterIndex: 0, selector: { by: 'text', value: 'x' }, timeoutMs: 1.5 }).ok, false)
})

// ---------- recipe-lint ----------

test('lint: 存量 hash 漂移报 error、描述性指纹报 warning、C3 cap 报 error', () => {
  const skill = makeSkill({ id: 'drift-skill' })
  const drifted = { ...skill, contentHash: 'deadbeef' }
  const skillIssues = lintSkill(drifted, { recipeIds: new Set() })
  assert.ok(skillIssues.some((i) => i.level === 'error' && i.field === 'contentHash'), 'hash drift must error')

  const descriptive = { ...skill, pageSignature: { ...skill.pageSignature, fingerprint: 'alarm list page with toggles' } }
  const revalidated = validateSkill(descriptive)
  assert.equal(revalidated.ok, true)
  const warnIssues = lintSkill(revalidated.skill, { recipeIds: new Set() })
  assert.ok(warnIssues.some((i) => i.level === 'warning' && i.field === 'pageSignature.fingerprint'))
  assert.ok(!warnIssues.some((i) => i.level === 'error'))

  const recipe = {
    version: 2,
    id: 'dup',
    package: 'com.example.app',
    intent: 'demo',
    pageSignature: { fingerprint: 'fp-ok' },
    steps: [{ cap: 'make_call', args: {} }],
    status: 'verified',
    createdAt: 1,
    updatedAt: 2,
  }
  const recipeIssues = lintRecipe(recipe, { seenIds: new Set() })
  assert.ok(recipeIssues.some((i) => i.level === 'error' && i.message.includes('blocked cap')))

  const { errors, warnings } = lintStores({ recipes: [recipe, recipe], skills: [drifted] })
  assert.ok(errors.some((e) => e.file === 'recipes.json' && e.message.includes('duplicate recipe id')))
  assert.ok(errors.some((e) => e.file === 'skills.json' && e.field === 'contentHash'))
  assert.ok(warnings.length >= 0)
})

// ---------- dsl-compiler ----------

test('dsl: skill 展开 + expect 糖 + 原生 cap + 变量优先级', () => {
  const skill = makeSkill()
  const doc = {
    name: 'wf-test',
    description: 'integration smoke',
    vars: { input_1: 900 },
    steps: [
      { cap: 'launch_app', args: { package: 'com.example.app' } },
      { skill: 'test-skill', vars: { input_1: 628 } },
      { expect: { by: 'text', value: 'Alarm', timeoutMs: 3000 } },
    ],
  }
  const result = compileWorkflow(doc, { skills: [skill], vars: {} })
  assert.equal(result.ok, true, JSON.stringify(result.errors ?? {}))
  const steps = result.plan.steps
  assert.equal(steps.length, 4)
  assert.deepEqual(steps[1], { cap: 'tap', args: { x: 500, y: 628 } }, 'step vars override doc vars')
  assert.deepEqual(steps[3], { cap: 'wait_ui', args: { selector: { by: 'text', value: 'Alarm', matchIndex: 0 }, timeoutMs: 3000 } })
  assert.equal(result.plan.on_failure, 'stop_and_report')
  assert.equal(result.plan.max_steps, 4)
})

test('dsl: CLI --var 优先级高于步骤 vars；number 强制类型与范围', () => {
  const skill = makeSkill()
  const doc = { name: 'wf', steps: [{ skill: 'test-skill' }] }
  const ok = compileWorkflow(doc, { skills: [skill], vars: { input_1: 700 } })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.plan.steps[0], { cap: 'tap', args: { x: 500, y: 700 } })

  const range = compileWorkflow(doc, { skills: [skill], vars: { input_1: 3000 } })
  assert.equal(range.ok, false)
  assert.ok(range.errors.some((e) => e.message.includes('outside')))

  const type = compileWorkflow(doc, { skills: [skill], vars: { input_1: 'abc' } })
  assert.equal(type.ok, false)
  assert.ok(type.errors.some((e) => e.message.includes('finite number')))

  const missing = compileWorkflow(doc, { skills: [skill], vars: {} })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.message.includes('missing required variable')))

  const undeclared = compileWorkflow(doc, { skills: [skill], vars: { input_1: 700, extra: 1 } })
  // 额外变量不报错（与 skill-runner 一致：未声明变量仅在 skill 重放入口拦截）
  assert.equal(undeclared.ok, true)
})

test('dsl: fail-closed —— 未 verified skill / 未知 skill / 未知与禁用 cap / 空步 / YAML 错误', () => {
  const candidate = makeSkill({ id: 'cand', status: 'candidate' })
  const doc = { name: 'wf', steps: [{ skill: 'cand' }] }
  const notVerified = compileWorkflow(doc, { skills: [candidate], vars: {} })
  assert.equal(notVerified.ok, false)
  assert.ok(notVerified.errors.some((e) => e.message.includes('only verified')))

  const unknown = compileWorkflow({ name: 'wf', steps: [{ skill: 'ghost' }] }, { skills: [candidate], vars: {} })
  assert.equal(unknown.ok, false)

  for (const badCap of ['make_call', 'send_sms', 'explode']) {
    const bad = compileWorkflow({ name: 'wf', steps: [{ cap: badCap }] }, { skills: [], vars: {} })
    assert.equal(bad.ok, false, badCap)
  }
  const empty = compileWorkflow({ name: 'wf', steps: [] }, { skills: [], vars: {} })
  assert.equal(empty.ok, false)
  const badYaml = compileWorkflowText('steps: [ {cap: tap, args: {x: :::', { skills: [], vars: {} })
  assert.equal(badYaml.ok, false)
  assert.ok(badYaml.errors[0].message.includes('YAML parse error'))
})

test('dsl: fromY===toY 的 swipe 组被跳过（镜像 skill-runner 语义）', () => {
  const skill = makeSkill({
    id: 'skip-test',
    variables: [{ name: 'h1', type: 'number', required: true }],
    plan: {
      intent: 'skip',
      on_failure: 'stop_and_report',
      max_steps: 2,
      steps: [
        { cap: 'swipe', args: { fromX: 1, fromY: '$h1', toX: 1, toY: '$h1' } },
        { cap: 'tap', args: { x: 2, y: 3 } },
      ],
    },
  })
  const result = compileWorkflow({ name: 'wf', steps: [{ skill: 'skip-test', vars: { h1: 100 } }] }, { skills: [skill], vars: {} })
  assert.equal(result.ok, true)
  assert.equal(result.plan.steps.length, 1)
  assert.equal(result.plan.steps[0].cap, 'tap')
})

test('dsl: repeat —— 整数次展开、0 省略该步、$var 解析、fail-closed', () => {
  const int = compileWorkflow({ name: 'wf', steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: 3 },
    { cap: 'swipe', args: { fromX: 1, fromY: 2, toX: 1, toY: 3 }, repeat: 0 },
    { cap: 'tap', args: { x: 3, y: 4 } },
  ] }, { skills: [], vars: {} })
  assert.equal(int.ok, true, JSON.stringify(int.errors ?? {}))
  assert.equal(int.plan.steps.length, 4)
  assert.deepEqual(int.plan.steps[0], { cap: 'tap', args: { x: 1, y: 2 } })
  assert.deepEqual(int.plan.steps[2], { cap: 'tap', args: { x: 1, y: 2 } }, 'repeat expands N copies')
  assert.deepEqual(int.plan.steps[3], { cap: 'tap', args: { x: 3, y: 4 } })
  assert.equal(int.plan.max_steps, 4)

  const viaVar = compileWorkflow({ name: 'wf', vars: { n: 2 }, steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: '$n' },
  ] }, { skills: [], vars: {} })
  assert.equal(viaVar.ok, true)
  assert.equal(viaVar.plan.steps.length, 2)

  const cliVar = compileWorkflow({ name: 'wf', steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: '$k' },
  ] }, { skills: [], vars: { k: '3' } })
  assert.equal(cliVar.ok, true)
  assert.equal(cliVar.plan.steps.length, 3)

  // repeat 展开可越过 plan 默认 32 步预算，但受硬上限 64 约束（编译器按 MAX_STEPS_HARD 校验）。
  const wide = compileWorkflow({ name: 'wf', steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: 50 },
  ] }, { skills: [], vars: {} })
  assert.equal(wide.ok, true, JSON.stringify(wide.errors ?? {}))
  assert.equal(wide.plan.steps.length, 50)
  const overHard = compileWorkflow({ name: 'wf', steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: 65 },
  ] }, { skills: [], vars: {} })
  assert.equal(overHard.ok, false)

  const missing = compileWorkflow({ name: 'wf', steps: [
    { cap: 'tap', args: { x: 1, y: 2 }, repeat: '$nope' },
  ] }, { skills: [], vars: {} })
  assert.equal(missing.ok, false)
  assert.ok(missing.errors.some((e) => e.message.includes('missing')))

  for (const bad of [1.5, -1, 65, 'abc', '$unk']) {
    const badResult = compileWorkflow({ name: 'wf', vars: { unk: 'x' }, steps: [
      { cap: 'tap', args: { x: 1, y: 2 }, repeat: bad },
    ] }, { skills: [], vars: {} })
    assert.equal(badResult.ok, false, `repeat=${String(bad)} must fail-closed`)
  }
})
