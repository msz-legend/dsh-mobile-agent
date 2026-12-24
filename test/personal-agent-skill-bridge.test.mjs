// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { skillFromDemonstration } from '../lib/personal-agent/skill-bridge.js'
import { createPersonalAgent } from '../lib/personal-agent.js'
import { createEventStore } from '../lib/personal-agent/event-store.js'

const navEvents = [
  { cap: 'launch_app', args: { package: 'com.huawei.appmarket' } },
  { cap: 'tap', args: { selector: { by: 'resourceId', value: 'com.huawei.appmarket:id/search' } } },
  { cap: 'swipe', args: { fromX: 100, fromY: 800, toX: 100, toY: 300 } },
  { cap: 'back', args: {} },
]

test('纯导航演示转为技能：保留定位与坐标，记录页面指纹', () => {
  const built = skillFromDemonstration({
    package: 'com.huawei.appmarket',
    intent: '打开应用市场搜索页',
    events: navEvents,
    pageSignature: { fingerprint: 'fp-market', resourceIds: ['com.huawei.appmarket:id/search'], ocrKeywords: ['搜索'] },
  })
  assert.equal(built.ok, true)
  assert.equal(built.skill.name, '打开应用市场搜索页')
  assert.equal(built.skill.pageFingerprint, 'fp-market')
  assert.deepEqual(built.skill.steps.map((step) => step.cap), ['launch_app', 'tap', 'swipe', 'back'])
  assert.deepEqual(built.skill.steps[1].args.selector, { by: 'resourceId', value: 'com.huawei.appmarket:id/search' })
  assert.deepEqual(built.skill.steps[2].args, { fromX: 100, fromY: 800, toX: 100, toY: 300 })
  assert.deepEqual(built.skill.appliesTo, [])
})

test('含自由文本输入的演示拒绝入技能表（用户数据不烘焙）', () => {
  const built = skillFromDemonstration({
    package: 'com.huawei.appmarket',
    events: [
      ...navEvents,
      { cap: 'input_text', args: { text: '保温杯' } },
    ],
  })
  assert.equal(built.ok, false)
  assert.equal(built.error, 'skill-requires-variables')
  assert.deepEqual(built.variables, ['text'])
})

test('敏感页面演示照旧拒录（C2 由配方层把关）', () => {
  const built = skillFromDemonstration({
    package: 'com.eg.android.AlipayGphone',
    pageText: '请输入支付密码',
    events: navEvents,
  })
  assert.equal(built.ok, false)
  assert.match(String(built.error), /c2-blocked/)
})

test('空演示与缺能力事件返回明确错误', () => {
  assert.equal(skillFromDemonstration({ package: 'a', events: [] }).error, 'empty-demonstration')
  assert.equal(skillFromDemonstration({ package: 'a', events: [{ nope: 1 }] }).error, 'invalid-event')
})

test('门面 learnSkillFromDemonstration 落库为 candidate，promote 后 verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-skill-bridge-'))
  try {
    const store = createEventStore({ filePath: join(dir, 'events.sqlite') })
    const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore: store, notify: async () => {} })
    const saved = agent.learnSkillFromDemonstration({
      package: 'com.huawei.appmarket',
      intent: '逛市场',
      events: navEvents,
      pageSignature: { fingerprint: 'fp-market', resourceIds: [], ocrKeywords: [] },
    })
    assert.equal(saved.ok, true)
    assert.equal(saved.status, 'candidate')
    const listed = agent.listSkills({ status: 'candidate' })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, '逛市场')
    // 文本型演示不会污染技能表
    const rejected = agent.learnSkillFromDemonstration({ package: 'com.huawei.appmarket', intent: '搜商品', events: [{ cap: 'input_text', args: { text: 'x' } }] })
    assert.equal(rejected.error, 'skill-requires-variables')
    assert.equal(agent.listSkills({}).length, 1)
    // 显式 promote 才转 verified
    assert.equal(agent.promoteSkill(saved.id), true)
    assert.equal(agent.listSkills({ status: 'verified' }).length, 1)
    store.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
