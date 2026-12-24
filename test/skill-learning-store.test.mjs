// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createSkillLearningStore } from '../lib/skill-learning-store.js'

const tmpDir = () => mkdtemp(path.join(os.tmpdir(), 'skill-learning-'))

const trace = (action = 'tap') => ({
  schemaVersion: 1,
  entries: [{ tool: 'phone_tap', action, status: 'ok', payload: { x: 1, y: 2 } }],
})

const newSkill = (title = '新建笔记') => ({
  schemaVersion: 1,
  title,
  description: '在笔记列表页新建一条笔记并写入正文。',
  package: 'com.example.notes',
  scene: { summary: '笔记列表页', signals: ['fab_add'] },
  procedure: [{ action: 'tap', target: 'resourceId=fab_add', purpose: '新建' }],
  caveats: [],
})

async function openStore(overrides = {}) {
  const dir = await tmpDir()
  const store = createSkillLearningStore({ dbPath: path.join(dir, 'skill-learning.sqlite'), log: () => {}, ...overrides })
  await store.open()
  return store
}

/** 入队并认领，返回 running 状态的任务（多数写入用例的前置）。 */
async function pendingJob(store, turn = '1', sessionId = 's1') {
  const { id } = await store.enqueue({ sessionId, turn, trace: trace() })
  const claimed = await store.claimNext({ owner: 'worker-a', leaseMs: 60_000 })
  assert.equal(claimed.id, id)
  return claimed
}

test('SLT1: schema is created and tables exist', async () => {
  const store = await openStore()
  const tables = store.tableNames().sort()
  assert.deepEqual(tables, ['skill_learning_jobs', 'skill_learning_meta', 'skill_revisions', 'skills'])
  await store.close()
})

test('SLT2: enqueue stores a pending job and returns its id', async () => {
  const store = await openStore()
  const result = await store.enqueue({ sessionId: 's1', turn: '3', trace: trace() })
  assert.equal(result.ok, true)
  assert.equal(typeof result.id, 'string')
  const job = await store.getJob(result.id)
  assert.equal(job.status, 'pending')
  assert.equal(job.sessionId, 's1')
  assert.equal(job.turn, '3')
  assert.equal(job.attempt, 0)
  await store.close()
})

test('SLT3: same session and turn never enqueue twice', async () => {
  const store = await openStore()
  const first = await store.enqueue({ sessionId: 's1', turn: '3', trace: trace() })
  const second = await store.enqueue({ sessionId: 's1', turn: '3', trace: trace('swipe') })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(second.id, first.id)
  assert.equal((await store.stats()).total, 1)
  await store.close()
})

test('SLT4: claim leases a job, second claim cannot take it', async () => {
  const store = await openStore()
  const { id } = await store.enqueue({ sessionId: 's1', turn: '1', trace: trace() })
  const claimed = await store.claimNext({ owner: 'worker-a', leaseMs: 60_000 })
  assert.equal(claimed.id, id)
  assert.equal(claimed.status, 'running')
  assert.equal(claimed.trace.entries.length, 1)
  const again = await store.claimNext({ owner: 'worker-b', leaseMs: 60_000 })
  assert.equal(again, null)
  await store.close()
})

test('SLT5: expired lease is reclaimable by another worker', async () => {
  const store = await openStore()
  const { id } = await store.enqueue({ sessionId: 's1', turn: '1', trace: trace() })
  const first = await store.claimNext({ owner: 'worker-a', leaseMs: 1 })
  assert.equal(first.id, id)
  await new Promise((resolve) => setTimeout(resolve, 15))
  const second = await store.claimNext({ owner: 'worker-b', leaseMs: 60_000 })
  assert.equal(second.id, id)
  assert.equal(second.leaseOwner, 'worker-b')
  await store.close()
})

test('SLT6: catalog hash changes when skills change, empty catalog is stable', async () => {
  const store = await openStore()
  const empty = await store.readCatalog()
  assert.deepEqual(empty.skills, [])
  assert.match(empty.catalogHash, /^[0-9a-f]{64}$/)
  assert.equal(empty.catalogHash, (await store.readCatalog()).catalogHash)

  const claimed = await pendingJob(store)
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: empty.catalogHash,
    decision: { decision: 'create_new', skillId: null, reason: '新场景', skill: newSkill(), confidence: 0.7 },
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.version, 1)
  assert.equal(applied.skillId.startsWith('skill-'), true)

  const after = await store.readCatalog()
  assert.equal(after.skills.length, 1)
  assert.notEqual(after.catalogHash, empty.catalogHash)
  await store.close()
})

test('SLT7: create_new writes version 1 candidate and activates it', async () => {
  const store = await openStore()
  const claimed = await pendingJob(store)
  await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: (await store.readCatalog()).catalogHash,
    decision: { decision: 'create_new', skillId: null, reason: '新场景', skill: newSkill(), confidence: 0.7 },
  })
  const skill = (await store.readCatalog()).skills[0]
  assert.equal(skill.activeVersion, 1)
  assert.equal(skill.versions.length, 1)
  assert.equal(skill.versions[0].status, 'candidate')
  assert.equal(skill.versions[0].content.title, '新建笔记')
  await store.close()
})

test('SLT8: update_existing appends a revision and bumps active version for candidate', async () => {
  const store = await openStore()
  const created = await store.createSkillDirect({ skill: newSkill(), reason: 'seed', jobId: 'seed-job' })
  assert.equal(created.ok, true)
  const catalog = await store.readCatalog()
  const target = catalog.skills[0]
  assert.equal(target.activeVersion, 1)

  const claimed = await pendingJob(store, '2')
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: catalog.catalogHash,
    decision: {
      decision: 'update_existing',
      skillId: target.id,
      reason: '补充一步',
      skill: newSkill('新建笔记（含引导弹窗）'),
      confidence: 0.6,
    },
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.version, 2)
  const updated = (await store.readCatalog()).skills[0]
  assert.equal(updated.activeVersion, 2)
  assert.equal(updated.versions.length, 2)
  assert.equal(updated.versions[1].status, 'candidate')
  assert.equal(updated.versions[1].content.title, '新建笔记（含引导弹窗）')
  await store.close()
})

test('SLT9: updating a verified skill adds pending_verification without moving active version', async () => {
  const store = await openStore()
  const created = await store.createSkillDirect({ skill: newSkill(), reason: 'seed', jobId: 'seed-job', status: 'verified' })
  assert.equal(created.ok, true)
  const catalog = await store.readCatalog()
  const target = catalog.skills[0]
  assert.equal(target.versions[0].status, 'verified')

  const claimed = await pendingJob(store, '3')
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: catalog.catalogHash,
    decision: {
      decision: 'update_existing',
      skillId: target.id,
      reason: '新增分支',
      skill: newSkill('新建笔记 v2'),
      confidence: 0.5,
    },
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.version, 2)
  const updated = (await store.readCatalog()).skills[0]
  assert.equal(updated.activeVersion, 1)
  assert.equal(updated.versions[1].status, 'pending_verification')
  await store.close()
})

test('SLT10: skip_duplicate writes no skill and records the decision', async () => {
  const store = await openStore()
  const claimed = await pendingJob(store, '4')
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: (await store.readCatalog()).catalogHash,
    decision: { decision: 'skip_duplicate', skillId: null, reason: '已覆盖', skill: null, confidence: 0.95 },
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.skillId, null)
  assert.deepEqual((await store.readCatalog()).skills, [])
  const job = await store.getJob(claimed.id)
  assert.equal(job.decision, 'skip_duplicate')
  assert.equal(job.status, 'succeeded')
  assert.equal(job.trace, null, 'trace body is cleared once the job reaches a terminal state')
  await store.close()
})

test('SLT11: stale catalog hash rejects the write and leaves no partial state', async () => {
  const store = await openStore()
  const staleHash = (await store.readCatalog()).catalogHash
  await store.createSkillDirect({ skill: newSkill('别的技能'), reason: 'seed', jobId: 'seed-job' })
  const claimed = await pendingJob(store, '5')
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: staleHash,
    decision: { decision: 'create_new', skillId: null, reason: 'x', skill: newSkill(), confidence: 0.4 },
  })
  assert.equal(applied.ok, false)
  assert.equal(applied.code, 'catalog-stale')
  assert.equal((await store.readCatalog()).skills.length, 1)
  const job = await store.getJob(claimed.id)
  assert.notEqual(job.status, 'succeeded')
  assert.equal(job.trace.entries.length, 1, 'failed attempt keeps the trace for retry')
  await store.close()
})

test('SLT12: update_existing for a missing skill is rejected', async () => {
  const store = await openStore()
  const claimed = await pendingJob(store, '6')
  const applied = await store.applyDecision({
    jobId: claimed.id,
    owner: 'worker-a',
    catalogHash: (await store.readCatalog()).catalogHash,
    decision: { decision: 'update_existing', skillId: 'nope', reason: 'x', skill: newSkill(), confidence: 0.3 },
  })
  assert.equal(applied.ok, false)
  assert.equal(applied.code, 'skill-not-found')
  await store.close()
})

test('SLT13: failure retries with backoff then dead-letters and clears trace', async () => {
  const store = await openStore({ maxAttempts: 2, backoffBaseMs: 10, backoffMaxMs: 20 })
  const { id } = await store.enqueue({ sessionId: 's1', turn: '9', trace: trace() })
  const claimed = await store.claimNext({ owner: 'w', leaseMs: 60_000 })
  assert.equal(claimed.id, id)
  const retried = await store.failJob({ jobId: id, owner: 'w', errorCode: 'llm-timeout', errorMessage: 'timed out' })
  assert.equal(retried.status, 'retry')
  assert.equal(retried.attempt, 1)

  const job = await store.getJob(id)
  assert.equal(job.status, 'retry')
  assert.equal(job.trace.entries.length, 1)

  // 退避未到期时不能被认领。
  assert.equal(await store.claimNext({ owner: 'w2', leaseMs: 60_000 }), null)
  await new Promise((resolve) => setTimeout(resolve, 100))

  const second = await store.claimNext({ owner: 'w2', leaseMs: 60_000 })
  assert.equal(second.id, id)
  const dead = await store.failJob({ jobId: id, owner: 'w2', errorCode: 'llm-timeout', errorMessage: 'timed out again' })
  assert.equal(dead.status, 'dead_letter')
  const final = await store.getJob(id)
  assert.equal(final.status, 'dead_letter')
  assert.equal(final.trace, null)
  assert.equal(final.errorCode, 'llm-timeout')
  await store.close()
})

test('SLT14: verified skills from skills.json are imported once as baseline', async () => {
  const dir = await tmpDir()
  const calls = []
  const readVerifiedSkills = async () => {
    calls.push(1)
    return [
      {
        id: 'legacy-verified',
        status: 'verified',
        description: '旧版已验证技能',
        package: 'com.example.notes',
        pageSignature: { fingerprint: 'fp', resourceIds: [], ocrKeywords: [] },
        preconditions: [],
        variables: [],
        plan: { intent: '', steps: [{ cap: 'tap', args: { x: 1 } }], on_failure: 'stop_and_report', max_steps: 32 },
      },
      { id: 'legacy-candidate', status: 'candidate', description: '候选不导入' },
    ]
  }
  const dbPath = path.join(dir, 'skill-learning.sqlite')
  const store = createSkillLearningStore({ dbPath, log: () => {}, readVerifiedSkills })
  await store.open()
  const catalog = await store.readCatalog()
  assert.equal(catalog.skills.length, 1)
  assert.equal(catalog.skills[0].id, 'legacy-verified')
  assert.equal(catalog.skills[0].versions[0].status, 'verified')
  assert.equal(calls.length, 1)
  await store.close()

  const reopened = createSkillLearningStore({ dbPath, log: () => {}, readVerifiedSkills })
  await reopened.open()
  assert.equal((await reopened.readCatalog()).skills.length, 1)
  assert.equal(calls.length, 1, 'import must not run twice')
  await reopened.close()
})

test('SLT15: enqueue rejects traces without a successful real action', async () => {
  const store = await openStore()
  const readOnly = { entries: [{ tool: 'phone_observe', action: 'observe', status: 'ok', payload: { format: 'png' } }] }
  const result = await store.enqueue({ sessionId: 's1', turn: '2', trace: readOnly })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'no-action')
  assert.equal((await store.stats()).total, 0)
  await store.close()
})
