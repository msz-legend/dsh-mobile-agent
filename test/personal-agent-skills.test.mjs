// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 技能（可复用操作配方）：步骤校验、版本与验证状态、管理路由。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventStore } from '../lib/personal-agent/event-store.js'
import { createPersonalAgent, normalizeSkillSteps } from '../lib/personal-agent.js'
import { createRuleEngine } from '../lib/personal-agent/rule-engine.js'
import { validateRule } from '../lib/personal-agent/rules-store.js'
import { registerRoutes, ROUTE_BASE } from '../lib/routes.js'

const fakeCtx = () => ({ options: {}, bridgeOptions: {}, webServer: { register: () => () => {} }, log: () => {} })

const call = async (handler, { url, method = 'GET', body = null, remote = null }) => {
  const headers = {}
  const req = {
    url,
    method,
    headers,
    socket: { remoteAddress: remote ?? '127.0.0.1' },
    on: (event, listener) => {
      if (event === 'data' && body !== null) listener(Buffer.from(body))
      else if (event === 'end') listener()
      return req
    },
    [Symbol.asyncIterator]: async function* () {
      if (body !== null) yield Buffer.from(body)
    },
  }
  let status = 200
  let text = ''
  const res = {
    writeHead: (code) => {
      status = code
    },
    end: (chunk) => {
      text += chunk ?? ''
    },
    setHeader: () => {},
    getHeader: () => undefined,
    headersSent: false,
  }
  await handler(req, res)
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  return { status, text, json }
}

test('技能步骤校验：能力合法、C3 拒绝、空名拒绝', () => {
  assert.deepEqual(normalizeSkillSteps([{ cap: 'tap', args: { x: 1 } }]), { ok: true, steps: [{ cap: 'tap', args: { x: 1 } }] })
  assert.equal(normalizeSkillSteps([]).error, 'invalid-skill-steps')
  assert.equal(normalizeSkillSteps([null]).error, 'invalid-skill-step')
  assert.equal(normalizeSkillSteps([{ cap: 'nope' }]).error, 'invalid-skill-cap')
  assert.equal(normalizeSkillSteps([{ cap: 'run_plan' }]).error, 'blocked-cap:nested-plan')
  assert.equal(normalizeSkillSteps([{ cap: 'make_call' }]).error, 'blocked-cap:standing-constraint')
})

test('技能存储：版本、验证状态与内容变化后重新验证', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skills-'))
  const store = createEventStore({ filePath: join(dir, 'store.sqlite') })
  try {
    const saved = store.saveSkill({ name: '关闹钟', description: '点掉闹钟通知', steps: [{ cap: 'tap', args: { x: 1, y: 2 } }] })
    assert.equal(saved.ok, true)
    assert.match(saved.id, /^skill-[a-f0-9]{16}$/)
    assert.equal(saved.version, 1)
    assert.equal(store.getSkill(saved.id).status, 'candidate')
    assert.deepEqual(store.getSkill(saved.id).steps, [{ cap: 'tap', args: { x: 1, y: 2 } }])
    assert.equal(store.listSkills().length, 1)

    assert.equal(store.promoteSkill(saved.id), true)
    assert.equal(store.getSkill(saved.id).status, 'verified')

    const updated = store.saveSkill({ name: '关闹钟', steps: [{ cap: 'tap', args: { x: 3, y: 4 } }] })
    assert.equal(updated.id, saved.id)
    assert.equal(updated.version, 2)
    // 配方内容变了，旧验证不再有效。
    assert.equal(store.getSkill(saved.id).status, 'candidate')
    assert.equal(store.listSkills({ status: 'verified' }).length, 0)

    assert.equal(store.deleteSkill(saved.id), true)
    assert.equal(store.deleteSkill(saved.id), false)
    assert.equal(store.getSkill(saved.id), null)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('技能路由：保存、列表、验证、删除，仅本机可用', async () => {
  const calls = []
  const agent = {
    saveSkill: (payload) => {
      calls.push(['save', payload])
      return { ok: true, id: 'skill-1', version: 1 }
    },
    listSkills: (options) => {
      calls.push(['list', options])
      return [{ id: 'skill-1', status: 'verified' }]
    },
    promoteSkill: (id) => {
      calls.push(['promote', id])
      return id === 'skill-1'
    },
    deleteSkill: (id) => {
      calls.push(['delete', id])
      return true
    },
    setSkillEnabled: (id, enabled) => {
      calls.push(['enable', id, enabled])
      return id === 'skill-1'
    },
    learnSkillFromDemonstration: (payload) => {
      calls.push(['learn', payload])
      return payload && Array.isArray(payload.events) && payload.events.length > 0
        ? { ok: true, id: 'skill-learned', status: 'candidate' }
        : { ok: false, error: 'empty-demonstration' }
    },
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const list = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills.json?status=verified&limit=5` })
  assert.equal(list.status, 200)
  assert.deepEqual(list.json.skills, [{ id: 'skill-1', status: 'verified' }])
  assert.deepEqual(calls[0], ['list', { status: 'verified', limit: 5 }])

  const saved = await call(handler, {
    url: `${ROUTE_BASE}/personal-agent/skills`,
    method: 'POST',
    body: JSON.stringify({ name: '关闹钟', steps: [{ cap: 'tap' }] }),
  })
  assert.equal(saved.status, 200)
  assert.equal(calls[1][0], 'save')

  const bad = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/promote`, method: 'POST', body: '{}' })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.error, 'invalid-skill-id')

  const promoted = await call(handler, {
    url: `${ROUTE_BASE}/personal-agent/skills/promote`,
    method: 'POST',
    body: JSON.stringify({ id: 'skill-1' }),
  })
  assert.equal(promoted.json.changed, true)
  assert.deepEqual(calls.at(-1), ['promote', 'skill-1'])

  const deleted = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/delete`, method: 'POST', body: JSON.stringify({ id: 'skill-1' }) })
  assert.equal(deleted.json.changed, true)

  const enabled = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/enable`, method: 'POST', body: JSON.stringify({ id: 'skill-1', enabled: false }) })
  assert.equal(enabled.json.changed, true)
  assert.deepEqual(calls.at(-1), ['enable', 'skill-1', false])
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/enable`, method: 'POST', body: JSON.stringify({ id: 'skill-1' }) })).json.error, 'enabled-must-be-boolean')
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/enable`, method: 'POST', body: JSON.stringify({ enabled: true }) })).json.error, 'invalid-skill-id')

  const learned = await call(handler, {
    url: `${ROUTE_BASE}/personal-agent/skills/learn`,
    method: 'POST',
    body: JSON.stringify({ package: 'com.huawei.appmarket', intent: '逛市场', events: [{ cap: 'tap', args: {} }] }),
  })
  assert.equal(learned.status, 200)
  assert.equal(learned.json.id, 'skill-learned')
  assert.deepEqual(calls.at(-1), ['learn', { package: 'com.huawei.appmarket', intent: '逛市场', events: [{ cap: 'tap', args: {} }] }])
  const learnEmpty = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/learn`, method: 'POST', body: JSON.stringify({ events: [] }) })
  assert.equal(learnEmpty.status, 400)
  assert.equal(learnEmpty.json.error, 'empty-demonstration')
  const learnRemote = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/learn`, method: 'POST', body: '{}', remote: '10.0.0.2' })
  assert.equal(learnRemote.status, 403)

  const remote = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills.json`, remote: '10.0.0.2' })
  assert.equal(remote.status, 403)
})

test('技能动作：规则校验 skillId', () => {
  const rule = (action) => ({ id: 'r-skill', trigger: { event: 'notification_posted' }, action })
  assert.equal(validateRule(rule({ type: 'skill', skillId: 'skill-aaaaaaaaaaaaaaaa' })).rule.action.skillId, 'skill-aaaaaaaaaaaaaaaa')
  assert.equal(validateRule(rule({ type: 'skill', skillId: 'nope' })).error, 'invalid-skill-id')
  assert.equal(validateRule(rule({ type: 'skill' })).error, 'invalid-skill-id')
})

test('技能动作：只执行已验证配方，并复用计划审批路径', async () => {
  const skill = { id: 'skill-aaaaaaaaaaaaaaaa', status: 'verified', steps: [{ cap: 'tap', args: { x: 1 } }] }
  const rule = (skillId) => ({
    id: 'use-skill',
    enabled: true,
    mode: 'execute',
    trigger: { event: 'notification_posted' },
    conditions: {},
    action: { type: 'skill', skillId },
    cooldownMs: 0,
  })
  const env = {
    event: 'notification_posted',
    payload: { packageName: 'com.example' },
    dedupeKey: 'd1',
    occurredAt: new Date(1_000_000).toISOString(),
  }

  const plans = []
  const engine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule(skill.id)] },
    executePlan: async (plan) => {
      plans.push(plan)
    },
    resolveSkill: async (id) => (id === skill.id ? skill : null),
    now: () => 1_000_000,
  })
  await engine.handleEnvelope(env)
  assert.equal(plans.length, 1)
  assert.equal(plans[0].skillId, skill.id)
  assert.deepEqual(plans[0].instructions, [{ cap: 'tap', args: { x: 1 } }])

  const candidatePlans = []
  const candidateEngine = createRuleEngine({
    rulesStore: { listEnabled: async () => [rule(skill.id)] },
    executePlan: async (plan) => {
      candidatePlans.push(plan)
    },
    resolveSkill: async () => ({ ...skill, status: 'candidate' }),
    now: () => 2_000_000,
  })
  await candidateEngine.handleEnvelope(env)
  assert.equal(candidatePlans.length, 0)
  assert.equal(candidateEngine.history()[0].outcome, 'skill-unavailable')
})

test('技能 manifest 导出与导入往返，导入总是回到候选状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skills-'))
  const eventStore = createEventStore({ filePath: join(dir, 'manifest.sqlite') })
  const agent = createPersonalAgent({ rulesFilePath: join(dir, 'rules.json'), eventStore, notify: async () => {} })
  try {
    const saved = agent.saveSkill({
      name: '关闹钟',
      description: '点掉闹钟通知',
      steps: [{ cap: 'tap', args: { x: 1 } }],
      appliesTo: ['notification_posted'],
      pageFingerprint: 'com.coloros.alarmclock#clock',
    })
    const exported = agent.exportSkill(saved.id)
    assert.equal(exported.ok, true)
    assert.equal(exported.manifest.manifestVersion, 1)
    assert.equal(exported.manifest.name, '关闹钟')
    assert.deepEqual(exported.manifest.steps, [{ cap: 'tap', args: { x: 1 } }])
    assert.deepEqual(exported.manifest.tools, ['tap'])
    assert.equal(exported.manifest.risk, 'write')
    assert.equal(exported.manifest.version, 1)
    assert.equal(exported.manifest.status, 'candidate')
    assert.match(exported.manifest.fingerprint, /^[a-f0-9]{16}$/)
    assert.deepEqual(exported.manifest.appliesTo, ['notification_posted'])
    assert.equal(exported.manifest.pageFingerprint, 'com.coloros.alarmclock#clock')

    const imported = agent.importSkill({ ...exported.manifest, name: '关闹钟（导入）' })
    assert.equal(imported.ok, true)
    assert.equal(agent.getSkill(imported.id).status, 'candidate')
    // 导入方自带的 tools/risk 不被信任，导出时按步骤重新推导。
    const reExported = agent.exportSkill(imported.id)
    assert.deepEqual(reExported.manifest.tools, ['tap'])
    assert.equal(reExported.manifest.risk, 'write')
    assert.deepEqual(reExported.manifest.appliesTo, ['notification_posted'])
    assert.equal(reExported.manifest.pageFingerprint, 'com.coloros.alarmclock#clock')

    // 启停不改变验证状态，导出带当前开关。
    assert.equal(agent.setSkillEnabled(imported.id, false), true)
    assert.equal(agent.getSkill(imported.id).enabled, false)
    assert.equal(agent.exportSkill(imported.id).manifest.enabled, false)
    assert.equal(agent.setSkillEnabled(imported.id, true), true)
    assert.equal(agent.getSkill(imported.id).enabled, true)
    assert.equal(agent.setSkillEnabled('skill-ffffffffffffffff', true), false)

    assert.equal(agent.importSkill({ ...exported.manifest, manifestVersion: 2 }).error, 'invalid-skill-manifest')
    assert.equal(agent.importSkill({ ...exported.manifest, steps: [{ cap: 'make_call' }] }).ok, false)
    // 适用事件必须是已知事件；页面指纹超长也拒绝。
    assert.equal(agent.importSkill({ ...exported.manifest, appliesTo: ['not-an-event'] }).error, 'invalid-skill-applies-to')
    assert.equal(agent.importSkill({ ...exported.manifest, pageFingerprint: 'x'.repeat(201) }).error, 'invalid-skill-page-fingerprint')
    assert.equal(agent.exportSkill('skill-ffffffffffffffff').error, 'skill-not-found')
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('技能 manifest 签名：配置密钥后拒绝未签名或被篡改的包', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skills-sign-'))
  const eventStore = createEventStore({ filePath: join(dir, 'manifest.sqlite') })
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
    skillSigningKey: 'test-signing-key',
  })
  try {
    const saved = agent.saveSkill({ name: '签名技能', steps: [{ cap: 'tap', args: { x: 1 } }] })
    const exported = agent.exportSkill(saved.id)
    assert.match(exported.manifest.signature, /^[a-f0-9]{64}$/)
    assert.equal(agent.importSkill(exported.manifest).ok, true)
    // 步骤被改动后签名不再匹配。
    assert.equal(agent.importSkill({ ...exported.manifest, steps: [{ cap: 'tap', args: { x: 2 } }] }).error, 'invalid-skill-signature')
    const unsigned = { ...exported.manifest }
    delete unsigned.signature
    assert.equal(agent.importSkill(unsigned).error, 'skill-manifest-unsigned')
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('技能 manifest 路由：导出与导入，仅本机可用', async () => {
  const agent = {
    exportSkill: (id) => (id === 'skill-1' ? { ok: true, manifest: { manifestVersion: 1 } } : { ok: false, error: 'skill-not-found' }),
    importSkill: (manifest) => (manifest?.manifestVersion === 1 ? { ok: true, id: 'skill-2' } : { ok: false, error: 'invalid-skill-manifest' }),
  }
  const { handler } = registerRoutes(fakeCtx(), { personalAgent: agent, log: () => {} })

  const exported = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/skill-1/export.json` })
  assert.equal(exported.status, 200)
  assert.equal(exported.json.manifest.manifestVersion, 1)
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/skill-x/export.json` })).status, 404)

  const imported = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/import`, method: 'POST', body: JSON.stringify({ manifestVersion: 1 }) })
  assert.equal(imported.status, 200)
  const invalid = await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/import`, method: 'POST', body: JSON.stringify({ manifestVersion: 9 }) })
  assert.equal(invalid.status, 400)
  assert.equal((await call(handler, { url: `${ROUTE_BASE}/personal-agent/skills/import`, method: 'POST', body: '{}', remote: '10.0.0.2' })).status, 403)
})

test('停用的技能在规则动作里视为不可用，重新启用后恢复执行', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-skills-'))
  const eventStore = createEventStore({ filePath: join(dir, 'disabled.sqlite') })
  const plans = []
  const agent = createPersonalAgent({
    rulesFilePath: join(dir, 'rules.json'),
    eventStore,
    notify: async () => {},
    executePlan: async (plan) => {
      plans.push(plan)
      return { ok: true }
    },
  })
  try {
    const saved = agent.saveSkill({ name: '关闹钟', steps: [{ cap: 'tap', args: { x: 1 } }] })
    assert.equal(agent.promoteSkill(saved.id), true)
    await agent.upsertRule({ id: 'r-skill', trigger: { event: 'notification_posted' }, action: { type: 'skill', skillId: saved.id }, mode: 'execute' })

    agent.setSkillEnabled(saved.id, false)
    await agent.handle({ event: 'notification_posted', payload: { packageName: 'com.coloros.alarmclock', id: 'n1', titleHash: 'aaaaaaaa', state: 'posted' } })
    assert.equal(plans.length, 0)
    assert.equal(agent.state().recentDecisions[0].outcome, 'skill-unavailable')

    agent.setSkillEnabled(saved.id, true)
    await agent.handle({ event: 'notification_posted', payload: { packageName: 'com.coloros.alarmclock', id: 'n2', titleHash: 'bbbbbbbb', state: 'posted' } })
    assert.equal(plans.length, 1)
    assert.equal(plans[0].skillId, saved.id)
  } finally {
    eventStore.close()
    await rm(dir, { recursive: true, force: true })
  }
})
