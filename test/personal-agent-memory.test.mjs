// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 记忆 MVP：资料 kv、Episodes 关键词检索、过期遗忘。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createEventStore } from '../lib/personal-agent/event-store.js'
import { buildMemoryContext } from '../lib/personal-agent/memory-context.js'

test('资料读写删：覆盖更新、按时间列出', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    assert.equal(store.setMemory({ key: 'user.name', value: '小明' }).ok, true)
    assert.equal(store.setMemory({ key: 'user.name', value: '小明同学', sensitivity: 'content' }).ok, true)
    const entry = store.getMemory('user.name')
    assert.equal(entry.value, '小明同学')
    assert.equal(entry.sensitivity, 'content')
    assert.equal(store.listMemories().length, 1)
    assert.equal(store.deleteMemory('user.name'), true)
    assert.equal(store.getMemory('user.name'), null)
    assert.equal(store.stats().memories, 0)
    assert.equal(store.setMemory({ key: '', value: 'x' }).error, 'invalid-memory-key')
    assert.equal(store.setMemory({ key: 'k', value: '' }).error, 'invalid-memory-value')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Episodes：关键词检索、通配符转义、过期条目不可见', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  let clock = 1_000_000
  const store = createEventStore({ filePath: join(dir, 'm.sqlite'), now: () => clock })
  try {
    assert.equal(store.addEpisode({ summary: '用户周五要交季度报告', detail: { topic: '报告' } }).ok, true)
    assert.equal(store.addEpisode({ summary: '提醒用户 100% 完成前检查', ttlMs: 1_000 }).ok, true)
    assert.equal(store.searchEpisodes('季度').length, 1)
    assert.equal(store.searchEpisodes('100%').length, 1)
    // % 被转义成字面量，不会当成通配符。
    assert.equal(store.searchEpisodes('%').length, 1)
    clock += 2_000
    assert.equal(store.searchEpisodes('100%').length, 0)
    assert.equal(typeof store.stats().fts, 'boolean')
    assert.equal(store.stats().episodes, 2)
    const pruned = store.prune()
    assert.equal(pruned.episodes, 1)
    assert.equal(store.stats().episodes, 1)
    assert.equal(store.searchEpisodes('季度').length, 1)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('资料记忆：置信度、过期时间与清理', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  let clock = 1_000_000
  const store = createEventStore({ filePath: join(dir, 'm.sqlite'), now: () => clock })
  try {
    store.setMemory({ key: 'timezone', value: 'Asia/Shanghai', source: 'explicit', confidence: 2, expiresAt: clock + 500 })
    const entry = store.getMemory('timezone')
    assert.equal(entry.confidence, 1, '置信度收敛到 0..1')
    assert.equal(entry.expiresAt, clock + 500)

    clock += 501
    assert.equal(store.getMemory('timezone'), null, '过期后读路径不可见')
    assert.equal(store.listMemories().length, 0)
    assert.equal(store.prune().memories, 1, '清理物理删除过期条目')
    store.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆变更日志：只记操作与元数据，可按 key 过滤', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    store.setMemory({ key: 'nickname', value: '小明', sensitivity: 'content', source: 'explicit', confidence: 0.9 })
    store.setMemory({ key: 'nickname', value: '小明同学' })
    assert.equal(store.deleteMemory('nickname'), true)
    assert.equal(store.deleteMemory('nickname'), false, '已删除的 key 不再记录')

    const changes = store.listMemoryChanges()
    assert.deepEqual(changes.map((item) => item.op), ['delete', 'set', 'set'])
    assert.equal(changes[1].detail.confidence, null, '未提供置信度时记 null')
    assert.equal(changes[2].detail.confidence, 0.9)
    assert.equal(changes[2].sensitivity, 'content')
    assert.equal(store.listMemoryChanges({ key: 'nickname' }).length, 3)
    assert.equal(store.listMemoryChanges({ key: 'other' }).length, 0)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆导出与清空：清空后检索为空并留变更日志', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    store.setMemory({ key: 'nickname', value: '小明' })
    store.addEpisode({ summary: '周五交付了报告', source: 'manual' })
    const exported = store.exportMemory()
    assert.equal(exported.profile.length, 1)
    assert.equal(exported.episodes.length, 1)

    assert.deepEqual(store.clearMemory(), { ok: true, profile: 1, episodes: 1 })
    assert.equal(store.listMemories().length, 0)
    assert.equal(store.searchEpisodes('交付').length, 0)
    assert.equal(store.listMemoryChanges()[0].op, 'clear')
    assert.equal(store.exportMemory().episodes.length, 0)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('看似凭据的值强制标记 sensitive，普通值保持原级', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    const secret = store.setMemory({ key: 'api', value: 'sk-abcdefghijklmnopqrstuvwx', sensitivity: 'content' })
    assert.equal(secret.ok, true)
    assert.equal(secret.sensitivity, 'sensitive')
    assert.equal(store.getMemory('api').sensitivity, 'sensitive')
    assert.equal(store.setMemory({ key: 'city', value: '上海' }).sensitivity, 'metadata')
    assert.equal(store.setMemory({ key: 'pwd', value: 'password=hunter2secret' }).sensitivity, 'sensitive')
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('敏感正文拒绝写入画像与情景记忆（验证码/密码/健康类）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    // 验证码：中文关键词与 4-8 位数字相邻
    const code = store.setMemory({ key: 'sms', value: '您的验证码是 582913，5 分钟内有效' })
    assert.deepEqual({ ok: code.ok, error: code.error, kind: code.kind }, { ok: false, error: 'sensitive-content-rejected', kind: 'verification-code' })
    // 英文 OTP 形态
    assert.equal(store.setMemory({ key: 'otp', value: 'Your OTP 4821 expires soon' }).kind, 'verification-code')
    // 密码赋值形态
    const pwd = store.setMemory({ key: 'pwd', value: '密码: hunter2secret', sensitivity: 'sensitive' })
    assert.deepEqual({ ok: pwd.ok, kind: pwd.kind }, { ok: false, kind: 'password' })
    // 健康类
    assert.equal(store.setMemory({ key: 'bp', value: '今早血压 135/85' }).kind, 'health')
    assert.equal(store.setMemory({ key: 'dx', value: 'doctor said diagnosis pending' }).kind, 'health')
    // 命中即拒绝，与声明敏感级无关；库里不留任何痕迹
    assert.equal(store.getMemory('sms'), null)
    assert.equal(store.getMemory('bp'), null)
    // 普通数字与普通文本不受影响
    assert.equal(store.setMemory({ key: 'order', value: '订单号 20240101 已发货' }).ok, true)
    assert.equal(store.setMemory({ key: 'note', value: '今天讨论了新版本排期' }).ok, true)
    // 情景记忆同样拒绝，并指出命中字段
    const episode = store.addEpisode({ summary: '用户告诉我验证码是 135246' })
    assert.equal(episode.ok, false)
    assert.equal(episode.error, 'sensitive-content-rejected')
    assert.equal(episode.kind, 'verification-code')
    const okEpisode = store.addEpisode({ summary: '用户偏好每周一上午开会', detail: { source: 'chat' } })
    assert.equal(okEpisode.ok, true)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆上下文：资料按置信度优先，与资料重复的 Episode 丢弃', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    store.setMemory({ key: 'low', value: '低置信资料', confidence: 0.2 })
    store.setMemory({ key: 'high', value: '高置信资料', confidence: 0.9 })
    store.setMemory({ key: 'secret', value: 'x', sensitivity: 'sensitive' })
    store.addEpisode({ summary: 'notice 高置信资料' })
    store.addEpisode({ summary: 'notice independent fragment' })

    const memory = buildMemoryContext(store, 'notice')
    assert.equal(memory.priority, 'profile-first')
    assert.deepEqual(memory.profile.map((item) => item.key), ['high', 'low'])
    const summaries = memory.episodes.map((episode) => episode.summary)
    assert.equal(summaries.some((summary) => summary.includes('高置信资料')), false)
    assert.equal(summaries.includes('notice independent fragment'), true)
    assert.equal(memory.profile.some((item) => item.key === 'secret'), false)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆上下文：显式条目压过高置信推断条目（PRD M5-F2）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-origin-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    // 推断条目置信度更高，但显式条目必须排在前。
    store.setMemory({ key: 'inferred', value: '模型推断的偏好', confidence: 0.95 })
    store.setMemory({ key: 'explicit', value: '用户亲口说的偏好', confidence: 0.3, origin: 'explicit' })
    const read = store.getMemory('explicit')
    assert.equal(read.origin, 'explicit')
    assert.equal(store.getMemory('inferred').origin, 'inferred')
    const memory = buildMemoryContext(store, 'x')
    assert.deepEqual(memory.profile.map((item) => item.key), ['explicit', 'inferred'])
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆上下文：空输入与缺省置信度', async () => {
  assert.equal(buildMemoryContext(null, 'x'), undefined)
  assert.equal(buildMemoryContext(undefined, 'x'), undefined)
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    store.setMemory({ key: 'no-confidence', value: '没有置信度' })
    store.setMemory({ key: 'with-confidence', value: '有置信度', confidence: 0.5 })
    const memory = buildMemoryContext(store, undefined)
    assert.deepEqual(memory.profile.map((item) => item.key), ['with-confidence', 'no-confidence'])
    assert.deepEqual(memory.episodes, [])
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Episode 默认保留期：未指定 TTL 时按库级保留期过期', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  let clock = 1_000_000
  const store = createEventStore({ filePath: join(dir, 'm.sqlite'), now: () => clock, episodeRetentionMs: 10_000 })
  try {
    assert.equal(store.addEpisode({ summary: '默认保留期条目' }).ok, true)
    assert.equal(store.searchEpisodes('默认保留期').length, 1)
    clock += 10_001
    assert.equal(store.searchEpisodes('默认保留期').length, 0)
    assert.equal(store.prune().episodes, 1)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('Episode 可按 id 删除，检索同步失效', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-memory-'))
  const store = createEventStore({ filePath: join(dir, 'm.sqlite') })
  try {
    const added = store.addEpisode({ summary: '要忘记的条目' })
    assert.equal(store.deleteEpisode(added.id), true)
    assert.equal(store.deleteEpisode(added.id), false)
    assert.equal(store.searchEpisodes('要忘记').length, 0)
  } finally {
    store.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('记忆上下文：同置信度按更新时间倒序', () => {
  const store = {
    listMemories: () => [
      { key: 'old', value: 'A', sensitivity: 'metadata', confidence: 0.5, updatedAt: 1 },
      { key: 'new', value: 'B', sensitivity: 'metadata', confidence: 0.5, updatedAt: 2 },
    ],
    searchEpisodes: () => [],
  }
  assert.deepEqual(buildMemoryContext(store, 'x').profile.map((item) => item.key), ['new', 'old'])
})

test('记忆上下文：按分类型配额与总字符预算裁剪，不截断单条内容', () => {
  const store = {
    listMemories: () => [
      { key: 'p1', value: 'X'.repeat(120), sensitivity: 'metadata', confidence: 0.9, updatedAt: 2 },
      { key: 'p2', value: 'Y'.repeat(120), sensitivity: 'metadata', confidence: 0.8, updatedAt: 2 },
    ],
    searchEpisodes: () => [
      { id: 'e1', summary: 'Z'.repeat(120) },
      { id: 'e2', summary: 'W'.repeat(120) },
    ],
  }
  const result = buildMemoryContext(store, 'x', { maxChars: 400 })
  assert.equal(result.profile.length, 1)
  assert.equal(result.profile[0].key, 'p1')
  assert.equal(result.episodes.length, 1)
  assert.equal(result.episodes[0].id, 'e1')
  assert.equal(result.budget.truncated, true)
  assert.ok(result.budget.usedChars <= result.budget.maxChars)
  assert.equal(result.budget.profileBudget + result.budget.episodeBudget, 400)
  assert.equal(result.profile[0].value, 'X'.repeat(120))
})
