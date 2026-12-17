// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  parseLearningDecision,
  redactTrace,
  traceDigest,
  traceHasSuccessfulAction,
  validateLearnedSkill,
} from '../lib/skill-learning-schema.js'

const learnedSkill = {
  schemaVersion: 1,
  title: '在笔记应用中新建一条笔记',
  description: '当用户要求记录一段文本且当前位于笔记列表页时，新建笔记并写入正文。',
  package: 'com.example.notes',
  scene: { summary: '笔记列表页，右下角有新建按钮', signals: ['fab_add', '笔记'] },
  procedure: [
    { action: 'tap', target: 'resourceId=fab_add', purpose: '进入新建笔记页' },
    { action: 'input_text', target: 'focused field', purpose: '写入正文' },
  ],
  caveats: ['首次进入可能弹出引导'],
}

test('SLS5: successful action detection ignores read-only observations', () => {
  const readOnly = { entries: [{ tool: 'phone_observe', action: 'observe', status: 'ok', payload: { format: 'png' } }] }
  assert.equal(traceHasSuccessfulAction(readOnly), false)
  const acted = { entries: [{ tool: 'phone_tap', action: 'tap', status: 'ok', payload: { x: 1, y: 2 } }] }
  assert.equal(traceHasSuccessfulAction(acted), true)
  const failed = { entries: [{ tool: 'phone_tap', action: 'tap', status: 'error', errorCode: 'approval-rejected', payload: { x: 1 } }] }
  assert.equal(traceHasSuccessfulAction(failed), false)
  const planned = { entries: [{ tool: 'phone_flow', action: 'run_plan', status: 'ok', plan: { steps: [{ cap: 'tap', args: { x: 1 } }] } }] }
  assert.equal(traceHasSuccessfulAction(planned), true)
})

test('SLS6: valid create_new decision parses with skill payload', () => {
  const parsed = parseLearningDecision(
    JSON.stringify({ decision: 'create_new', skillId: null, reason: '目录中没有笔记类技能', skill: learnedSkill, confidence: 0.8 }),
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.decision.decision, 'create_new')
  assert.equal(parsed.decision.skillId, null)
  assert.equal(parsed.decision.reason, '目录中没有笔记类技能')
  assert.equal(parsed.decision.skill.title, learnedSkill.title)
  assert.equal(parsed.decision.confidence, 0.8)
})

test('SLS7: skip_duplicate needs no skill and is preserved verbatim', () => {
  const parsed = parseLearningDecision(
    JSON.stringify({ decision: 'skip_duplicate', skillId: null, reason: '已有技能覆盖同一场景', skill: null, confidence: 0.9 }),
  )
  assert.equal(parsed.ok, true)
  assert.equal(parsed.decision.decision, 'skip_duplicate')
  assert.equal(parsed.decision.skill, null)
})

test('SLS8: update_existing requires an existing skill id', () => {
  const missingId = parseLearningDecision(
    JSON.stringify({ decision: 'update_existing', skillId: null, reason: '补充一步', skill: learnedSkill }),
  )
  assert.equal(missingId.ok, false)
  assert.equal(missingId.code, 'missing-skill-id')

  const ok = parseLearningDecision(
    JSON.stringify({ decision: 'update_existing', skillId: 'skill-1', reason: '补充一步', skill: learnedSkill }),
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.decision.skillId, 'skill-1')
})

test('SLS9: malformed or non-conforming model output is rejected, never coerced', () => {
  assert.equal(parseLearningDecision('not json').code, 'invalid-json')
  assert.equal(parseLearningDecision('{"decision":"merge"}').code, 'invalid-decision')
  assert.equal(parseLearningDecision(JSON.stringify({ decision: 'create_new', reason: '', skill: learnedSkill })).code, 'missing-reason')
  assert.equal(parseLearningDecision(JSON.stringify({ decision: 'create_new', reason: 'x', skill: null })).code, 'missing-skill')
  assert.equal(parseLearningDecision(JSON.stringify({ decision: 'create_new', reason: 'x', skill: { title: '' } })).code, 'invalid-skill')
})

test('SLS10: fenced JSON is accepted, surrounding prose is not trusted', () => {
  const fenced = '```json\n' + JSON.stringify({ decision: 'skip_duplicate', reason: '覆盖', confidence: 0.5 }) + '\n```'
  const parsed = parseLearningDecision(fenced)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.decision.decision, 'skip_duplicate')
  assert.equal(parseLearningDecision('好的，我的结论是：' + JSON.stringify({ decision: 'skip_duplicate', reason: 'x' })).code, 'invalid-json')
})

test('SLS11: learned skill contract enforces lengths, shapes and redaction', () => {
  assert.equal(validateLearnedSkill(learnedSkill).ok, true)
  assert.equal(validateLearnedSkill({ ...learnedSkill, title: '' }).ok, false)
  assert.equal(validateLearnedSkill({ ...learnedSkill, description: 'ab' }).ok, false)
  assert.equal(validateLearnedSkill({ ...learnedSkill, procedure: [] }).ok, false)
  assert.equal(validateLearnedSkill({ ...learnedSkill, procedure: [{ action: '', target: 'x', purpose: 'y' }] }).ok, false)
  assert.equal(validateLearnedSkill({ ...learnedSkill, signals: undefined }).ok, true)
  assert.equal(
    validateLearnedSkill({ ...learnedSkill, caveats: ['我的密码是 123456'] }).ok,
    false,
  )
  const tooLong = { ...learnedSkill, caveats: ['x'.repeat(2000)] }
  assert.equal(validateLearnedSkill(tooLong).ok, false)
})

test('SLS12: trace with no entries still digests deterministically', () => {
  assert.equal(traceDigest({}), traceDigest({ entries: [] }))
  assert.equal(redactTrace({}).entries.length, 0)
})
