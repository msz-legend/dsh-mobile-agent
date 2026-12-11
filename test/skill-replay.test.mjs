import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createSkillStore, skillMatchesContext, validateSkill } from '../lib/skill-store.js'
import { createSkillRunner, renderSkillVariables } from '../lib/skill-runner.js'
import { skillFromRecipe } from '../lib/skill-migration.js'

const baseSkill = {
  id: 'notes-capture',
  version: 1,
  status: 'verified',
  description: '在笔记应用中新建笔记并写入一段调用方提供的文本',
  package: 'com.example.notes',
  pageSignature: { fingerprint: 'notes-list-v1', resourceIds: ['fab_add'], ocrKeywords: [] },
  preconditions: [{ type: 'screen_state', value: 'on' }],
  variables: [{ name: 'note_text', source: 'caller', required: true, maxLength: 200 }],
  plan: {
    intent: '新建笔记',
    steps: [
      { cap: 'launch_app', args: { package: 'com.example.notes' } },
      { cap: 'input_text', args: { text: '$note_text' } },
    ],
    on_failure: 'stop_and_report',
    max_steps: 4,
  },
}

test('skill store validates and persists skills; only verified skills are runnable', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-skills-'))
  const store = createSkillStore({ filePath: path.join(dir, 'skills.json') })
  const checked = validateSkill(baseSkill)
  assert.equal(checked.ok, true, checked.error)
  const saved = await store.save(checked.skill)
  assert.equal(saved.ok, true)
  await store.save({ ...baseSkill, id: 'candidate-skill', status: 'candidate', plan: { ...baseSkill.plan, intent: '候选' } })
  const runnable = await store.listRunnable()
  assert.deepEqual(runnable.map((s) => s.id), ['notes-capture'])
  assert.equal(skillMatchesContext(checked.skill, {
    packageName: 'com.example.notes',
    fingerprint: 'notes-list-v1',
    version: 1,
    contentHash: checked.skill.contentHash,
  }).ok, true)
  assert.equal(skillMatchesContext(checked.skill, { packageName: 'com.other' }).reason, 'package-mismatch')
  const persisted = JSON.parse(await readFile(path.join(dir, 'skills.json'), 'utf8'))
  assert.equal(persisted.skills.length, 2)
})

test('skill replay binds a device-side page check and never falls back to another device', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-skills-'))
  const store = createSkillStore({ filePath: path.join(dir, 'skills.json') })
  const saved = await store.save(validateSkill(baseSkill).skill)
  const dispatches = []
  let modelCalls = 0
  const runner = createSkillRunner({
    skillStore: store,
    flowRunner: {
      run: async (req) => {
        dispatches.push(req)
        return { status: 'ok', data: { results: [] } }
      },
    },
    log: () => { modelCalls += 1 },
  })
  const result = await runner.run({
    skillId: 'notes-capture',
    version: 1,
    contentHash: saved.skill.contentHash,
    variables: { note_text: '来自事件的正文' },
    context: { packageName: 'com.example.notes', fingerprint: 'notes-list-v1' },
    deviceId: 'phone-A',
    sessionId: 's1',
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.mode, 'deterministic-replay')
  assert.equal(result.modelRouted, false)
  assert.ok(Number.isFinite(result.replayTimings.totalMs) && result.replayTimings.totalMs >= 0)
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].deviceId, 'phone-A')
  assert.equal(dispatches[0].verification.algorithm, 'page-signature-v1')
  assert.equal(dispatches[0].verification.expectedPackage, 'com.example.notes')
  assert.equal(dispatches[0].verification.expectedFingerprint, 'notes-list-v1')
  assert.deepEqual(dispatches[0].verification.preconditions, [{ type: 'screen_state', value: 'on' }])
  assert.equal(modelCalls, 0)

  // A replay without an explicit device must fail closed — no silent fallback.
  const omitted = await runner.run({
    skillId: 'notes-capture',
    version: 1,
    contentHash: saved.skill.contentHash,
    variables: { note_text: 'x' },
  })
  assert.equal(omitted.error.code, 'device-id-required')
  assert.equal(dispatches.length, 1)

  // Caller context cannot override the recorded target.
  const wrongHash = await runner.run({
    skillId: 'notes-capture',
    version: 1,
    contentHash: 'deadbeef',
    variables: { note_text: 'x' },
    context: { packageName: 'com.example.notes', fingerprint: 'notes-list-v1' },
    deviceId: 'phone-A',
  })
  assert.equal(wrongHash.error.code, 'content-hash-mismatch')
  assert.equal(dispatches.length, 1)
})

test('renderSkillVariables only replaces whole-string placeholders', () => {
  assert.deepEqual(renderSkillVariables({ a: ['$x', 'prefix-$x'] }, { x: 'OK' }), {
    ok: true,
    value: { a: ['OK', 'prefix-$x'] },
    missing: null,
  })
  assert.equal(renderSkillVariables('$missing', {}).ok, false)
})

test('anchor: fingerprints downgrade device check to resource-id anchors and require anchors', async () => {
  const anchorSkill = {
    ...baseSkill,
    id: 'notes-anchor',
    pageSignature: { fingerprint: 'anchor:notes-inbox', resourceIds: ['com.example.notes:id/list'] },
    plan: { ...baseSkill.plan, intent: '锚点校验' },
  }
  const checked = validateSkill(anchorSkill)
  assert.equal(checked.ok, true, checked.error)
  assert.equal(checked.skill.pageSignature.fingerprint, 'anchor:notes-inbox')

  // anchor: 模式必须携带非空 resourceIds，否则拒绝（不能退化成无校验放行）。
  const missingAnchors = validateSkill({
    ...anchorSkill,
    id: 'notes-anchor-empty',
    pageSignature: { fingerprint: 'anchor:notes-inbox', resourceIds: [] },
  })
  assert.equal(missingAnchors.ok, false)
  assert.match(missingAnchors.error, /anchor: fingerprint requires non-empty pageSignature.resourceIds/)

  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-skills-anchor-'))
  const store = createSkillStore({ filePath: path.join(dir, 'skills.json') })
  const saved = await store.save(checked.skill)
  assert.equal(saved.ok, true)
  const dispatches = []
  const runner = createSkillRunner({
    skillStore: store,
    flowRunner: { run: async (req) => { dispatches.push(req); return { status: 'ok', result: { steps: 0, results: [] } } } },
  })
  const result = await runner.run({
    skillId: 'notes-anchor',
    version: 1,
    contentHash: saved.skill.contentHash,
    variables: { note_text: 'x' },
    context: { packageName: 'com.example.notes', fingerprint: 'anchor:notes-inbox' },
    deviceId: 'phone-A',
  })
  assert.equal(result.status, 'ok', JSON.stringify(result))
  // 设备端 verification 携带锚点列表，跳过全页指纹比对。
  assert.deepEqual(dispatches[0].verification.expectedResourceIds, ['com.example.notes:id/list'])
})

test('recipe migration creates candidate skill with placeholders, never concrete input text or coordinates', async () => {
  const recipe = {
    version: 2,
    status: 'verified',
    id: 'recipe-1',
    package: 'com.example.notes',
    pageSignature: { fingerprint: 'notes-list-v1' },
    intent: '新建笔记',
    steps: [
      { cap: 'launch_app', args: { package: 'com.example.notes' } },
      { cap: 'input_text', args: { text: '用户实际输入的敏感正文' } },
      { cap: 'swipe', args: { fromX: 330, fromY: 660, toX: 330, toY: 845, durationMs: 400 } },
    ],
  }
  const migrated = skillFromRecipe(recipe, { description: '迁移后的笔记新建技能' })
  assert.equal(migrated.ok, true, migrated.error)
  assert.equal(migrated.skill.status, 'candidate')
  // 1 text variable + 5 numeric gesture variables; same-looking fromX/toX stay
  // independent so a caller can skip one swipe without changing the other.
  assert.equal(migrated.skill.variables.length, 6)
  assert.equal(migrated.skill.plan.steps[1].args.text, '$input_1')
  assert.equal(migrated.skill.plan.steps[2].args.fromY, '$input_3')
  assert.equal(migrated.skill.variables.find((v) => v.name === 'input_3').type, 'number')
  assert.equal(JSON.stringify(migrated.skill).includes('用户实际输入的敏感正文'), false)
  assert.equal(migrated.skill.plan.steps[2].args.fromY === 660, false)
})

test('numeric variable declarations validate type and range without changing legacy text variables', () => {
  const numeric = validateSkill({
    ...baseSkill,
    id: 'numeric-vars',
    variables: [
      { name: 'from_y', source: 'caller', required: true, type: 'number', min: 0, max: 2760 },
      { name: 'note_text', source: 'caller', required: true, maxLength: 20 },
    ],
    plan: {
      ...baseSkill.plan,
      steps: [
        { cap: 'swipe', args: { fromX: 500, fromY: '$from_y', toX: 500, toY: 750, durationMs: 400 } },
        { cap: 'input_text', args: { text: '$note_text' } },
      ],
    },
  })
  assert.equal(numeric.ok, true, numeric.error)
  assert.deepEqual(numeric.skill.variables[0], {
    name: 'from_y', source: 'caller', required: true, type: 'number', min: 0, max: 2760,
  })
  assert.equal('type' in numeric.skill.variables[1], false)
  assert.match(validateSkill({ ...baseSkill, variables: [{ name: 'from_y', type: 'boolean' }] }).error, /unsupported variable type/)
  assert.match(validateSkill({ ...baseSkill, variables: [{ name: 'from_y', type: 'number', min: 10, max: 1 }] }).error, /min greater than max/)
  assert.match(validateSkill({ ...baseSkill, variables: [{ name: 'from_y', type: 'number', min: 'x' }] }).error, /invalid variable min/)
})

test('replay rejects mistyped/out-of-range numeric variables and drops zero-distance swipe groups', async () => {
  const checked = validateSkill({
    ...baseSkill,
    id: 'numeric-replay',
    description: '按位移参数滑动的通用技能',
    variables: [
      { name: 'from_y', source: 'caller', required: true, type: 'number', min: 0, max: 2760 },
      { name: 'to_y', source: 'caller', required: true, type: 'number', min: 0, max: 2760 },
    ],
    plan: {
      ...baseSkill.plan,
      steps: [
        { cap: 'swipe', args: { fromX: 500, fromY: '$from_y', toX: 500, toY: 750, durationMs: 400 } },
        { cap: 'swipe', args: { fromX: 500, fromY: 750, toX: 500, toY: '$to_y', durationMs: 400 } },
      ],
    },
  })
  assert.equal(checked.ok, true, checked.error)
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-skills-numeric-'))
  const store = createSkillStore({ filePath: path.join(dir, 'skills.json') })
  const saved = await store.save(checked.skill)
  assert.equal(saved.ok, true)
  const dispatches = []
  const runner = createSkillRunner({
    skillStore: store,
    flowRunner: { run: async (req) => { dispatches.push(req); return { status: 'ok' } } },
  })
  const baseReq = {
    skillId: 'numeric-replay',
    version: 1,
    contentHash: saved.skill.contentHash,
    context: { packageName: 'com.example.notes', fingerprint: 'notes-list-v1' },
    deviceId: 'phone-A',
  }
  const mistyped = await runner.run({ ...baseReq, variables: { from_y: '935', to_y: 935 } })
  assert.equal(mistyped.error.code, 'variable-type-mismatch')
  const outOfRange = await runner.run({ ...baseReq, variables: { from_y: 5000, to_y: 935 } })
  assert.equal(outOfRange.error.code, 'variable-out-of-range')
  assert.equal(dispatches.length, 0)

  const result = await runner.run({ ...baseReq, variables: { from_y: 750, to_y: 935 } })
  assert.equal(result.status, 'ok', JSON.stringify(result))
  assert.equal(dispatches.length, 1)
  // First swipe (750 -> 750) is a caller-side skip; only the real gesture runs.
  assert.equal(dispatches[0].plan.steps.length, 1)
  assert.deepEqual(dispatches[0].plan.steps[0].args, { fromX: 500, fromY: 750, toX: 500, toY: 935, durationMs: 400 })
})
