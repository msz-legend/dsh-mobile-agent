// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * SkillLearningStore — 自动沉淀的 SQLite 存储层。
 *
 * 边界：
 *   - 只负责持久化：任务队列、版本化 Skill 记录、目录读取与哈希、事务落库；
 *   - 不判断"是否重复/该更新还是新建"——那由 LLM 决定（见 skill-learning-worker.js）；
 *   - 与 skills.json / recipes.json 完全隔离，只在首次建库时只读导入 verified Skill 作基线。
 *
 * 使用 Node 22+ 内置 node:sqlite（无新依赖）。WAL + busy_timeout + 外键。
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { traceDigest, traceHasSuccessfulAction } from './skill-learning-schema.js'

export const LEARNING_DB_FILENAME = 'skill-learning.sqlite'
export const JOB_STATUSES = Object.freeze(['pending', 'running', 'retry', 'succeeded', 'dead_letter'])
export const REVISION_STATUSES = Object.freeze(['candidate', 'verified', 'pending_verification', 'uncertain', 'failed'])
export const IMPORT_MARKER_KEY = 'json-baseline-imported'

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  active_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_revisions (
  skill_id TEXT NOT NULL REFERENCES skills(id),
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('candidate','verified','pending_verification','uncertain','failed')),
  content_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  source_job_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (skill_id, version)
);
CREATE TABLE IF NOT EXISTS skill_learning_jobs (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  turn TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','running','retry','succeeded','dead_letter')),
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  trace_json TEXT,
  trace_digest TEXT NOT NULL,
  decision TEXT,
  decision_json TEXT,
  target_skill_id TEXT,
  revision_version INTEGER,
  error_code TEXT,
  error_message TEXT,
  next_attempt_at INTEGER NOT NULL,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_learning_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_claimable ON skill_learning_jobs (status, next_attempt_at);
`

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** 默认库路径：<DSH_PROFILE_DIR|~/.dsh>/dsh-mobile-bridge/app-memory/skill-learning.sqlite */
export function defaultLearningDbPath() {
  const base = process.env.DSH_PROFILE_DIR || path.join(homedir(), '.dsh')
  return path.join(base, 'dsh-mobile-bridge', 'app-memory', LEARNING_DB_FILENAME)
}

const dedupeKeyOf = (sessionId, turn) =>
  createHash('sha256').update(`${sessionId}\u0000${turn}`).digest('hex')

/** 目录哈希：覆盖每个 Skill 的生效版本与全部修订，供提交时 compare-and-commit。 */
function catalogHashOf(rows) {
  const canonical = rows.map((row) => ({
    id: row.id,
    activeVersion: row.activeVersion,
    versions: row.versions.map((version) => ({
      version: version.version,
      status: version.status,
      content: version.content,
      reason: version.reason,
      sourceJobId: version.sourceJobId,
    })),
  }))
  return createHash('sha256').update(stableStringify(canonical)).digest('hex')
}

/**
 * @param {object} options
 * @param {string} [options.dbPath] 库文件路径（测试注入临时文件）
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.maxAttempts] 单任务最大尝试次数
 * @param {number} [options.backoffBaseMs] 退避基数
 * @param {number} [options.backoffMaxMs] 退避上限
 * @param {() => number} [options.now]
 * @param {() => Promise<object[]>} [options.readVerifiedSkills] 首次建库导入源
 */
export function createSkillLearningStore({
  dbPath = defaultLearningDbPath(),
  log = () => {},
  maxAttempts = 3,
  backoffBaseMs = 2_000,
  backoffMaxMs = 60_000,
  now = () => Date.now(),
  readVerifiedSkills = null,
} = {}) {
  let db = null
  let opened = false

  const requireDb = () => {
    if (db === null) throw Object.assign(new Error('skill-learning store is not open'), { code: 'store-closed' })
    return db
  }

  const tx = (fn) => {
    const handle = requireDb()
    handle.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      handle.exec('COMMIT')
      return result
    } catch (error) {
      try {
        handle.exec('ROLLBACK')
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      throw error
    }
  }

  const tableNames = () => {
    const handle = requireDb()
    return handle
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => row.name)
  }

  const readCatalogSync = () => {
    const handle = requireDb()
    const skills = handle.prepare('SELECT id, active_version, created_at, updated_at FROM skills ORDER BY created_at, id').all()
    const revisions = handle
      .prepare('SELECT skill_id, version, status, content_json, reason, source_job_id, created_at FROM skill_revisions ORDER BY skill_id, version')
      .all()
    const bySkill = new Map()
    for (const row of revisions) {
      const list = bySkill.get(row.skill_id) ?? []
      list.push({
        version: row.version,
        status: row.status,
        content: JSON.parse(row.content_json),
        reason: row.reason,
        sourceJobId: row.source_job_id,
        createdAt: row.created_at,
      })
      bySkill.set(row.skill_id, list)
    }
    const catalog = skills.map((row) => ({
      id: row.id,
      activeVersion: row.active_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      versions: bySkill.get(row.id) ?? [],
    }))
    return { skills: catalog, catalogHash: catalogHashOf(catalog) }
  }

  /** 写入一条修订；返回 {skillId, version}。调用方必须已在事务内。 */
  const insertRevision = ({ skillId, version, status, content, reason, jobId, timestamp, createSkill }) => {
    const handle = requireDb()
    if (createSkill) {
      handle
        .prepare('INSERT INTO skills (id, active_version, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(skillId, version, timestamp, timestamp)
    }
    handle
      .prepare(
        'INSERT INTO skill_revisions (skill_id, version, status, content_json, reason, source_job_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(skillId, version, status, JSON.stringify(content), reason, jobId, timestamp)
    return { skillId, version }
  }

  const jobRowToJob = (row) => {
    if (!row) return null
    return {
      id: row.id,
      dedupeKey: row.dedupe_key,
      sessionId: row.session_id,
      turn: row.turn,
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      trace: row.trace_json === null ? null : JSON.parse(row.trace_json),
      traceDigest: row.trace_digest,
      decision: row.decision,
      decisionJson: row.decision_json === null ? null : JSON.parse(row.decision_json),
      targetSkillId: row.target_skill_id,
      revisionVersion: row.revision_version,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      nextAttemptAt: row.next_attempt_at,
      leaseOwner: row.lease_owner,
      leaseExpiresAt: row.lease_expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  const markSucceeded = (jobId, { decision, decisionJson, skillId, version, timestamp }) => {
    requireDb()
      .prepare(
        `UPDATE skill_learning_jobs
            SET status='succeeded', decision=?, decision_json=?, target_skill_id=?, revision_version=?,
                trace_json=NULL, error_code=NULL, error_message=NULL, lease_owner=NULL, lease_expires_at=NULL,
                updated_at=?
          WHERE id=?`,
      )
      .run(decision, decisionJson === null ? null : JSON.stringify(decisionJson), skillId, version, timestamp, jobId)
  }

  const open = async () => {
    if (opened) return
    await mkdir(path.dirname(dbPath), { recursive: true })
    const { DatabaseSync } = await import('node:sqlite')
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA busy_timeout = 5000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(SCHEMA_SQL)
    opened = true
    await importJsonBaseline()
  }

  /** 首次建库时只读导入 skills.json 中 verified 的 Skill，作为去重基线。 */
  const importJsonBaseline = async () => {
    if (typeof readVerifiedSkills !== 'function') return { imported: 0 }
    const marker = requireDb().prepare('SELECT value FROM skill_learning_meta WHERE key = ?').get(IMPORT_MARKER_KEY)
    if (marker !== undefined) return { imported: 0 }
    let skills = []
    try {
      skills = await readVerifiedSkills()
    } catch (error) {
      log(`skill-learning: baseline import skipped: ${error?.message ?? error}`)
      return { imported: 0 }
    }
    const timestamp = now()
    let imported = 0
    tx(() => {
      for (const raw of Array.isArray(skills) ? skills : []) {
        if (!isPlainObject(raw) || typeof raw.id !== 'string' || raw.id === '') continue
        if (raw.status !== 'verified') continue
        const exists = requireDb().prepare('SELECT 1 AS ok FROM skills WHERE id = ?').get(raw.id)
        if (exists !== undefined) continue
        insertRevision({
          skillId: raw.id,
          version: 1,
          status: 'verified',
          content: raw,
          reason: 'imported from skills.json (verified baseline)',
          jobId: 'json-baseline',
          timestamp,
          createSkill: true,
        })
        imported += 1
      }
      requireDb()
        .prepare('INSERT INTO skill_learning_meta (key, value) VALUES (?, ?)')
        .run(IMPORT_MARKER_KEY, JSON.stringify({ imported, at: timestamp }))
    })
    if (imported > 0) log(`skill-learning: imported ${imported} verified skill(s) from skills.json`)
    return { imported }
  }

  return {
    dbPath,

    open,
    tableNames,

    async close() {
      if (db === null) return
      try {
        db.close()
      } finally {
        db = null
        opened = false
      }
    },

    /** 入队一条学习任务；同 (sessionId, turn) 幂等。 */
    async enqueue({ sessionId, turn, trace }) {
      if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, code: 'missing-session' }
      if (typeof turn !== 'string' || turn === '') return { ok: false, code: 'missing-turn' }
      if (!traceHasSuccessfulAction(trace)) return { ok: false, code: 'no-action' }
      const handle = requireDb()
      const dedupeKey = dedupeKeyOf(sessionId, turn)
      const existing = handle.prepare('SELECT id FROM skill_learning_jobs WHERE dedupe_key = ?').get(dedupeKey)
      if (existing !== undefined) return { ok: true, id: existing.id, duplicate: true }

      const timestamp = now()
      const id = `job-${randomUUID()}`
      try {
        handle
          .prepare(
            `INSERT INTO skill_learning_jobs
               (id, dedupe_key, session_id, turn, status, attempt, max_attempts, trace_json, trace_digest,
                next_attempt_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, dedupeKey, sessionId, turn, maxAttempts, JSON.stringify(trace), traceDigest(trace), timestamp, timestamp, timestamp)
      } catch (error) {
        // 并发插入撞唯一键：按重复处理，不抛给事件流。
        const again = handle.prepare('SELECT id FROM skill_learning_jobs WHERE dedupe_key = ?').get(dedupeKey)
        if (again !== undefined) return { ok: true, id: again.id, duplicate: true }
        throw error
      }
      return { ok: true, id }
    },

    async getJob(id) {
      return jobRowToJob(requireDb().prepare('SELECT * FROM skill_learning_jobs WHERE id = ?').get(id))
    },

    /** 认领一条可执行任务（pending 或到期 retry，或租约过期的 running）。 */
    async claimNext({ owner, leaseMs = 120_000 }) {
      const handle = requireDb()
      const timestamp = now()
      const row = handle
        .prepare(
          `SELECT * FROM skill_learning_jobs
            WHERE (status IN ('pending','retry') AND next_attempt_at <= ?)
               OR (status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?))
            ORDER BY next_attempt_at, created_at
            LIMIT 1`,
        )
        .get(timestamp, timestamp)
      if (row === undefined) return null
      const result = handle
        .prepare(
          `UPDATE skill_learning_jobs
              SET status='running', lease_owner=?, lease_expires_at=?, attempt=attempt+1, updated_at=?
            WHERE id=? AND status=? AND (lease_owner IS NULL OR lease_owner=?)`,
        )
        .run(owner, timestamp + leaseMs, timestamp, row.id, row.status, row.lease_owner ?? '')
      if (Number(result.changes) === 0) return null
      return jobRowToJob(handle.prepare('SELECT * FROM skill_learning_jobs WHERE id = ?').get(row.id))
    },

    /** 记录一次失败：未耗尽则退避重试，耗尽则进死信并清空轨迹正文。 */
    async failJob({ jobId, owner, errorCode = 'unknown', errorMessage = '' }) {
      const handle = requireDb()
      const row = handle.prepare('SELECT * FROM skill_learning_jobs WHERE id = ?').get(jobId)
      if (row === undefined) return { ok: false, code: 'job-not-found' }
      const timestamp = now()
      const attempt = row.attempt
      const exhausted = attempt >= row.max_attempts
      if (exhausted) {
        handle
          .prepare(
            `UPDATE skill_learning_jobs
                SET status='dead_letter', trace_json=NULL, error_code=?, error_message=?,
                    lease_owner=NULL, lease_expires_at=NULL, updated_at=?
              WHERE id=?`,
          )
          .run(String(errorCode).slice(0, 80), String(errorMessage).slice(0, 600), timestamp, jobId)
        return { ok: true, status: 'dead_letter', attempt }
      }
      const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.max(0, attempt - 1))
      handle
        .prepare(
          `UPDATE skill_learning_jobs
              SET status='retry', error_code=?, error_message=?, next_attempt_at=?,
                  lease_owner=NULL, lease_expires_at=NULL, updated_at=?
            WHERE id=?`,
        )
        .run(String(errorCode).slice(0, 80), String(errorMessage).slice(0, 600), timestamp + delay, timestamp, jobId)
      return { ok: true, status: 'retry', attempt, delayMs: delay }
    },

    /** 读取完整目录（所有逻辑 Skill 与其全部修订）+ 目录哈希。 */
    async readCatalog() {
      return readCatalogSync()
    },

    /** 直接写入一条 Skill（首次导入与测试用），不经过 LLM。 */
    async createSkillDirect({ skill, reason = 'direct', jobId = 'direct', status = 'candidate' }) {
      if (!isPlainObject(skill)) return { ok: false, code: 'invalid-skill' }
      if (!REVISION_STATUSES.includes(status)) return { ok: false, code: 'invalid-status' }
      const timestamp = now()
      const skillId = typeof skill.id === 'string' && skill.id !== '' ? skill.id : `skill-${randomUUID()}`
      try {
        const written = tx(() =>
          insertRevision({
            skillId,
            version: 1,
            status,
            content: skill,
            reason,
            jobId,
            timestamp,
            createSkill: true,
          }),
        )
        return { ok: true, ...written }
      } catch (error) {
        return { ok: false, code: 'db-error', error: String(error?.message ?? error) }
      }
    },

    /**
     * 在单事务内落库 LLM 决策。
     *
     * 先核对目录哈希（模型调用期间目录变化即放弃），再按决策写入：
     *   skip_duplicate → 不写 Skill；
     *   update_existing → 追加修订（verified 目标只加 pending_verification，不动 active_version）；
     *   create_new → 新建逻辑 Skill，version=1 candidate。
     */
    async applyDecision({ jobId, owner, catalogHash, decision }) {
      if (!isPlainObject(decision)) return { ok: false, code: 'invalid-decision' }
      const handle = requireDb()
      const timestamp = now()
      const current = readCatalogSync()
      if (typeof catalogHash !== 'string' || catalogHash !== current.catalogHash) {
        return { ok: false, code: 'catalog-stale', catalogHash: current.catalogHash }
      }

      try {
        return tx(() => {
          if (decision.decision === 'skip_duplicate') {
            markSucceeded(jobId, { decision: 'skip_duplicate', decisionJson: decision, skillId: null, version: null, timestamp })
            return { ok: true, decision: 'skip_duplicate', skillId: null, version: null }
          }

          if (decision.decision === 'create_new') {
            const skillId = `skill-${randomUUID()}`
            const written = insertRevision({
              skillId,
              version: 1,
              status: 'candidate',
              content: decision.skill,
              reason: decision.reason,
              jobId,
              timestamp,
              createSkill: true,
            })
            markSucceeded(jobId, {
              decision: 'create_new',
              decisionJson: decision,
              skillId: written.skillId,
              version: written.version,
              timestamp,
            })
            return { ok: true, decision: 'create_new', ...written }
          }

          if (decision.decision !== 'update_existing') {
            return { ok: false, code: 'invalid-decision' }
          }
          const target = current.skills.find((skill) => skill.id === decision.skillId)
          if (target === undefined) return { ok: false, code: 'skill-not-found' }
          const activeRevision = target.versions.find((version) => version.version === target.activeVersion)
          const nextVersion = target.versions.reduce((max, version) => Math.max(max, version.version), 0) + 1
          const status = activeRevision?.status === 'verified' ? 'pending_verification' : 'candidate'
          const written = insertRevision({
            skillId: target.id,
            version: nextVersion,
            status,
            content: decision.skill,
            reason: decision.reason,
            jobId,
            timestamp,
            createSkill: false,
          })
          if (status === 'candidate') {
            handle.prepare('UPDATE skills SET active_version = ?, updated_at = ? WHERE id = ?').run(nextVersion, timestamp, target.id)
          } else {
            handle.prepare('UPDATE skills SET updated_at = ? WHERE id = ?').run(timestamp, target.id)
          }
          markSucceeded(jobId, {
            decision: 'update_existing',
            decisionJson: decision,
            skillId: written.skillId,
            version: written.version,
            timestamp,
          })
          return { ok: true, decision: 'update_existing', ...written }
        })
      } catch (error) {
        return { ok: false, code: 'db-error', error: String(error?.message ?? error) }
      }
    },

    async stats() {
      const handle = requireDb()
      const rows = handle.prepare('SELECT status, COUNT(*) AS count FROM skill_learning_jobs GROUP BY status').all()
      const byStatus = {}
      for (const row of rows) byStatus[row.status] = row.count
      const skills = handle.prepare('SELECT COUNT(*) AS count FROM skills').get()
      return { total: rows.reduce((sum, row) => sum + row.count, 0), byStatus, skills: skills?.count ?? 0 }
    },
  }
}
