// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * Personal Agent 持久化事件存储（PRD M2-F2/M2-F4/F5，里程碑 1）。
 *
 * 设计要点：
 * - 事件真相源是 SQLite（WAL）：崩溃/重启后可查询、可回放、可清理。
 * - 幂等键是 (source_id, event_id) 复合主键：手机重发同一事件只落一行。
 * - 投递与消费分离：event_deliveries 记录每个消费者（规则引擎、记忆、评测）
 *   的投递状态，失败退避重试，超限进 DLQ，不阻塞其它事件。
 * - 隐私最小化：sensitive 事件只存元数据；正文不写日志、不进审计。
 * - 决策单独成表，替代内存里最近 50 条。
 *
 * 所有时间均为毫秒时间戳；now() 可注入以便测试。
 */

import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'

/** 事件默认保留 14 天；PRD 开放问题 3 允许 7 到 30 天。 */
export const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000
// Episode 的默认保留期：没有显式 TTL 的记忆也按最小化原则过期。
export const DEFAULT_EPISODE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** 事件表容量上限：保留期之外的第二道闸，防磁盘无限增长。 */
export const DEFAULT_MAX_EVENTS = 50_000
export const DEFAULT_MAX_INBOX_ITEMS = 500

/** 单条投递最多尝试次数，超过进入 DLQ（status='dead'）。 */
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5

const SCHEMA_VERSION = 1

/** 不进库的凭据类字段：任何隐私级别都剔除。 */
const CREDENTIAL_PAYLOAD_KEYS = [
  'password',
  'token',
  'secret',
  'otp',
  'code',
  'cookie',
  'authorization',
  'clipboard',
]

/** 只有 sensitive 事件才剔除的正文键。 */
const CONTENT_PAYLOAD_KEYS = ['title', 'text']

const DDL = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS events (
    source_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    privacy_class TEXT NOT NULL,
    occurred_at INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    correlation_id TEXT,
    trace_id TEXT,
    payload_json TEXT NOT NULL,
    PRIMARY KEY (source_id, event_id)
  );
  CREATE INDEX IF NOT EXISTS events_received_at ON events(received_at);
  CREATE TABLE IF NOT EXISTS event_deliveries (
    source_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    consumer TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_retry_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (source_id, event_id, consumer),
    FOREIGN KEY (source_id, event_id) REFERENCES events(source_id, event_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS deliveries_status ON event_deliveries(consumer, status, next_retry_at);
  CREATE TABLE IF NOT EXISTS decisions (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id TEXT NOT NULL,
    source_id TEXT,
    event_id TEXT,
    outcome TEXT NOT NULL,
    reason TEXT,
    mode TEXT,
    detail_json TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS decisions_at ON decisions(at);
  CREATE INDEX IF NOT EXISTS decisions_rule ON decisions(rule_id, at);
  CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    payload_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    next_run_at INTEGER,
    worker_id TEXT,
    claimed_at INTEGER,
    last_error TEXT,
    result_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, next_run_at);
  CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    job_id INTEGER,
    rule_id TEXT,
    event_source_id TEXT,
    event_id TEXT,
    mode TEXT,
    status TEXT NOT NULL,
    backend TEXT,
    provider TEXT,
    model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    prompt_hash TEXT,
    output_summary TEXT,
    error_code TEXT,
    latency_ms INTEGER,
    started_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS runs_started ON runs(started_at);
  CREATE TABLE IF NOT EXISTS run_steps (
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    detail_json TEXT,
    at INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq),
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rule_revisions (
    rule_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    rule_json TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (rule_id, version)
  );
  CREATE TABLE IF NOT EXISTS memory_profile (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    sensitivity TEXT NOT NULL DEFAULT 'metadata',
    source TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY,
    summary TEXT NOT NULL,
    detail_json TEXT,
    source TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS episodes_created ON episodes(created_at);
  CREATE TABLE IF NOT EXISTS skills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL,
    status TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS skills_status ON skills(status);
  CREATE TABLE IF NOT EXISTS audit_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    rule_id TEXT,
    run_id TEXT,
    step_id INTEGER,
    action TEXT,
    args_digest TEXT,
    decision TEXT NOT NULL,
    approver TEXT,
    detail_json TEXT,
    prev_hash TEXT NOT NULL,
    hash TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS action_invocations (
    idempotency_key TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    args_digest TEXT NOT NULL,
    status TEXT NOT NULL,
    result_json TEXT,
    at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_id INTEGER NOT NULL,
    action TEXT NOT NULL,
    args_digest TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    risk TEXT,
    status TEXT NOT NULL,
    requested_at INTEGER NOT NULL,
    decided_at INTEGER,
    detail_json TEXT
  );
  CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, requested_at);
  CREATE TABLE IF NOT EXISTS memory_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    op TEXT NOT NULL,
    key TEXT NOT NULL,
    sensitivity TEXT,
    source TEXT,
    detail_json TEXT
  );
  CREATE INDEX IF NOT EXISTS memory_changes_key ON memory_changes(key, seq);
  CREATE TABLE IF NOT EXISTS inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    rule_id TEXT,
    run_id TEXT,
    title TEXT NOT NULL,
    body TEXT,
    priority INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'unread',
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS inbox_status ON inbox(status, created_at);
  CREATE TABLE IF NOT EXISTS automation_grants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id TEXT NOT NULL,
    action TEXT NOT NULL,
    args_digest TEXT NOT NULL,
    device_id TEXT,
    created_at INTEGER NOT NULL,
    UNIQUE(rule_id, action, args_digest)
  );
  CREATE INDEX IF NOT EXISTS automation_grants_rule ON automation_grants(rule_id);
  CREATE TABLE IF NOT EXISTS feedback_drafts (
    id TEXT PRIMARY KEY,
    run_id TEXT,
    rule_id TEXT,
    kind TEXT NOT NULL,
    draft_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    settled_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS feedback_drafts_status ON feedback_drafts(status, created_at);
`

const asNonEmptyString = (value, max = 200) =>
  typeof value === 'string' && value.length > 0 && value.length <= max ? value : null

const asFiniteNumber = (value) => (Number.isFinite(value) ? value : null)

/** 只保留白名单字段的纯 JSON 值（对象/数组/字符串/数字/布尔/null）。 */
function toJsonValue(value, depth = 0) {
  if (value === null) return null
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (depth >= 4) return null
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => toJsonValue(item, depth + 1))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value).slice(0, 50)) out[key] = toJsonValue(item, depth + 1)
    return out
  }
  return null
}

/**
 * 入库前的最小化：sensitive 事件只留元数据，任何事件都剔除凭据类字段。
 * 返回 JSON 字符串，永不抛异常（坏值降级为 {}）。
 */
export function sanitizePayloadForStorage(payload, privacyClass) {
  const safe = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const out = {}
  for (const [key, value] of Object.entries(safe)) {
    const lowered = key.toLowerCase()
    const credential = CREDENTIAL_PAYLOAD_KEYS.some((needle) => lowered === needle || lowered.endsWith(`_${needle}`))
    if (credential) continue
    if (privacyClass === 'sensitive' && CONTENT_PAYLOAD_KEYS.includes(lowered)) continue
    out[key] = toJsonValue(value)
  }
  return JSON.stringify(out)
}

/**
 * 创建事件存储。
 * @param {object} options
 * @param {string} [options.filePath] SQLite 路径；测试用 ':memory:'。
 * @param {() => number} [options.now]
 * @param {number} [options.retentionMs]
 * @param {number} [options.maxEvents]
 * @param {number} [options.maxInboxItems]
 * @param {number} [options.maxDeliveryAttempts]
 * @param {(line: string) => void} [options.log]
 */
export function createEventStore({
  filePath = ':memory:',
  now = Date.now,
  retentionMs = DEFAULT_RETENTION_MS,
  maxEvents = DEFAULT_MAX_EVENTS,
  maxInboxItems = DEFAULT_MAX_INBOX_ITEMS,
  maxDeliveryAttempts = DEFAULT_MAX_DELIVERY_ATTEMPTS,
  episodeRetentionMs = DEFAULT_EPISODE_RETENTION_MS,
  log = () => {},
} = {}) {
  const db = new DatabaseSync(filePath)
  // :memory: 上 WAL 会返回 memory，属无害；文件库必须 WAL 才能并发读。
  try {
    db.exec('PRAGMA journal_mode = WAL')
  } catch (error) {
    log(`event-store: WAL unavailable: ${error?.message ?? error}`)
  }
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(DDL)
  // 轻量迁移：老库缺少的列按需补齐。PRAGMA 检查保证重复启动时幂等。
  const ensureColumn = (table, column, ddl) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)
    if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
  }
  ensureColumn('memory_profile', 'confidence', 'confidence REAL')
  ensureColumn('memory_profile', 'expires_at', 'expires_at INTEGER')
  ensureColumn('memory_profile', 'origin', "origin TEXT NOT NULL DEFAULT 'inferred'")
  ensureColumn('runs', 'trace_id', 'trace_id TEXT')
  ensureColumn('runs', 'latency_ms', 'latency_ms INTEGER')
  ensureColumn('skills', 'enabled', 'enabled INTEGER NOT NULL DEFAULT 1')
  ensureColumn('skills', 'applies_to', 'applies_to TEXT')
  ensureColumn('skills', 'page_fingerprint', 'page_fingerprint TEXT')
  ensureColumn('approvals', 'risk', 'risk TEXT')
  // Episodes 全文索引：FTS5 可用时用 MATCH，否则 searchEpisodes 自动退回 LIKE。
  let ftsAvailable = false
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(summary, detail, content='episodes', content_rowid='rowid');
      CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
        INSERT INTO episodes_fts(rowid, summary, detail) VALUES (new.rowid, new.summary, new.detail_json);
      END;
      CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
        INSERT INTO episodes_fts(episodes_fts, rowid, summary, detail) VALUES ('delete', old.rowid, old.summary, old.detail_json);
      END;
      CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
        INSERT INTO episodes_fts(episodes_fts, rowid, summary, detail) VALUES ('delete', old.rowid, old.summary, old.detail_json);
        INSERT INTO episodes_fts(rowid, summary, detail) VALUES (new.rowid, new.summary, new.detail_json);
      END;
    `)
    ftsAvailable = true
  } catch (error) {
    log(`event-store: FTS unavailable, falling back to LIKE: ${error?.message ?? error}`)
  }
  db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION))
  db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)').run('created_at', String(now()))

  const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO events
      (source_id, event_id, type, privacy_class, occurred_at, received_at, correlation_id, trace_id, payload_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertDelivery = db.prepare(`
    INSERT OR IGNORE INTO event_deliveries
      (source_id, event_id, consumer, status, attempts, next_retry_at, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', 0, NULL, ?, ?)
  `)
  const insertDecision = db.prepare(`
    INSERT INTO decisions (rule_id, source_id, event_id, outcome, reason, mode, detail_json, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertJob = db.prepare(`
    INSERT INTO jobs (job_type, status, payload_json, max_attempts, next_run_at, created_at, updated_at)
    VALUES (?, 'queued', ?, ?, ?, ?, ?)
  `)
  const insertRun = db.prepare(`
    INSERT INTO runs
      (run_id, job_id, rule_id, event_source_id, event_id, mode, status, backend, prompt_hash, trace_id, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertRunStep = db.prepare(`
    INSERT INTO run_steps (run_id, seq, kind, detail_json, at) VALUES (?, ?, ?, ?, ?)
  `)

  /**
   * 落库一条已归一化的 v2 信封。重复 (sourceId,eventId) 返回 duplicate。
   * 只有落库成功（非 duplicate 或已存在）才是 ACK 的依据。
   */
  const appendEvent = (envelope, { consumers = [] } = {}) => {
    if (envelope === null || typeof envelope !== 'object') return { accepted: false, duplicate: false, error: 'event-must-be-object' }
    const sourceId = asNonEmptyString(envelope.sourceId, 120)
    const eventId = asNonEmptyString(envelope.eventId, 160)
    const type = asNonEmptyString(envelope.event, 60)
    if (sourceId === null) return { accepted: false, duplicate: false, error: 'invalid-source-id' }
    if (eventId === null) return { accepted: false, duplicate: false, error: 'invalid-event-id' }
    if (type === null) return { accepted: false, duplicate: false, error: 'invalid-event-type' }

    const receivedAt = asFiniteNumber(envelope.receivedAt) ?? now()
    const occurredAt = asFiniteNumber(envelope.occurredAt) ?? receivedAt
    const privacyClass = ['metadata', 'content', 'sensitive'].includes(envelope.privacyClass) ? envelope.privacyClass : 'metadata'
    const payloadJson = sanitizePayloadForStorage(envelope.payload, privacyClass)

    const result = insertEvent.run(
      sourceId,
      eventId,
      type,
      privacyClass,
      occurredAt,
      receivedAt,
      asNonEmptyString(envelope.correlationId, 200),
      asNonEmptyString(envelope.traceId, 200),
      payloadJson,
    )
    const duplicate = result.changes === 0
    if (!duplicate) {
      for (const consumer of consumers) {
        const name = asNonEmptyString(consumer, 80)
        if (name !== null) insertDelivery.run(sourceId, eventId, name, receivedAt, receivedAt)
      }
    }
    return { accepted: true, duplicate, sourceId, eventId, receivedAt }
  }

  /** 某消费者当前可投递的事件（最多 limit 条，按接收顺序）。 */
  const claimDeliveries = (consumer, limit = 20) => {
    const name = asNonEmptyString(consumer, 80)
    if (name === null) return []
    const at = now()
    const rows = db
      .prepare(
        `SELECT d.source_id, d.event_id, d.attempts, e.type, e.privacy_class, e.received_at, e.payload_json
           FROM event_deliveries d JOIN events e ON e.source_id = d.source_id AND e.event_id = d.event_id
          WHERE d.consumer = ? AND d.status IN ('pending', 'retrying')
            AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?)
          ORDER BY e.received_at, e.event_id LIMIT ?`,
      )
      .all(name, at, Math.max(1, Math.floor(limit)))
    return rows.map((row) => ({
      sourceId: row.source_id,
      eventId: row.event_id,
      type: row.type,
      privacyClass: row.privacy_class,
      receivedAt: row.received_at,
      attempts: row.attempts,
      payload: JSON.parse(row.payload_json),
    }))
  }

  /** 单条投递状态（不存在时返回 null）；用于判断重复事件是否已处理完。 */
  const getDelivery = (sourceId, eventId, consumer) => {
    const row = db
      .prepare(`SELECT status, attempts, next_retry_at, last_error FROM event_deliveries WHERE source_id = ? AND event_id = ? AND consumer = ?`)
      .get(sourceId, eventId, consumer)
    if (row === undefined) return null
    return { status: row.status, attempts: row.attempts, nextRetryAt: row.next_retry_at, lastError: row.last_error }
  }

  /** 投递成功：标记 done。 */
  const completeDelivery = (sourceId, eventId, consumer) => {
    const result = db
      .prepare(`UPDATE event_deliveries SET status = 'done', updated_at = ? WHERE source_id = ? AND event_id = ? AND consumer = ?`)
      .run(now(), sourceId, eventId, consumer)
    return result.changes > 0
  }

  /**
   * 投递失败：attempts+1，未超限则退避重试，超限进 DLQ（status='dead'）。
   * 返回 {status:'retrying'|'dead', nextRetryAt}。
   */
  const failDelivery = (sourceId, eventId, consumer, error, { backoffMs = 30_000 } = {}) => {
    const row = db
      .prepare(`SELECT attempts FROM event_deliveries WHERE source_id = ? AND event_id = ? AND consumer = ?`)
      .get(sourceId, eventId, consumer)
    if (row === undefined) return { status: 'missing' }
    const attempts = row.attempts + 1
    const at = now()
    if (attempts >= maxDeliveryAttempts) {
      db.prepare(
        `UPDATE event_deliveries SET status = 'dead', attempts = ?, last_error = ?, updated_at = ? WHERE source_id = ? AND event_id = ? AND consumer = ?`,
      ).run(attempts, String(error ?? 'unknown').slice(0, 500), at, sourceId, eventId, consumer)
      return { status: 'dead', attempts }
    }
    const nextRetryAt = at + backoffMs * 2 ** (attempts - 1)
    db.prepare(
      `UPDATE event_deliveries SET status = 'retrying', attempts = ?, last_error = ?, next_retry_at = ?, updated_at = ? WHERE source_id = ? AND event_id = ? AND consumer = ?`,
    ).run(attempts, String(error ?? 'unknown').slice(0, 500), nextRetryAt, at, sourceId, eventId, consumer)
    return { status: 'retrying', attempts, nextRetryAt }
  }

  /** DLQ 重放：把 dead 投递重置为 pending。 */
  const replayDeadLetters = (consumer) => {
    const result = db
      .prepare(
        `UPDATE event_deliveries SET status = 'pending', attempts = 0, next_retry_at = NULL, last_error = NULL, updated_at = ?
          WHERE consumer = ? AND status = 'dead'`,
      )
      .run(now(), consumer)
    return result.changes
  }

  /** 记录一条规则决策。 */
  const recordDecision = ({ ruleId, sourceId, eventId, outcome, reason, mode, detail } = {}) => {
    const rule = asNonEmptyString(ruleId, 120)
    const result = asNonEmptyString(outcome, 120)
    if (rule === null || result === null) return { recorded: false, error: 'invalid-decision' }
    const info = insertDecision.run(
      rule,
      asNonEmptyString(sourceId, 120),
      asNonEmptyString(eventId, 160),
      result,
      reason === undefined || reason === null ? null : String(reason).slice(0, 300),
      asNonEmptyString(mode, 20),
      detail === undefined ? null : JSON.stringify(toJsonValue(detail)).slice(0, 4000),
      now(),
    )
    return { recorded: true, seq: Number(info.lastInsertRowid) }
  }

  /** 按接收时间倒序查询事件（不含正文以外的敏感字段）。 */
  const listEvents = ({ since = 0, type = null, limit = 100 } = {}) => {
    const typeFilter = typeof type === 'string' && type.length > 0 ? type : null
    const rows = db
      .prepare(
        `SELECT source_id, event_id, type, privacy_class, occurred_at, received_at, correlation_id, trace_id, payload_json
           FROM events WHERE received_at >= ? AND (? IS NULL OR type = ?)
           ORDER BY received_at DESC, event_id DESC LIMIT ?`,
      )
      .all(Math.max(0, Math.floor(since)), typeFilter, typeFilter, Math.max(1, Math.min(500, Math.floor(limit))))
    return rows.map((row) => ({
      sourceId: row.source_id,
      eventId: row.event_id,
      type: row.type,
      privacyClass: row.privacy_class,
      occurredAt: row.occurred_at,
      receivedAt: row.received_at,
      correlationId: row.correlation_id,
      traceId: row.trace_id,
      payload: JSON.parse(row.payload_json),
    }))
  }

  /** 单条事件：给只读回放/排障用。 */
  const getEvent = (sourceId, eventId) => {
    const source = asNonEmptyString(sourceId, 120)
    const id = asNonEmptyString(eventId, 160)
    if (source === null || id === null) return null
    const row = db
      .prepare(
        `SELECT source_id, event_id, type, privacy_class, occurred_at, received_at, correlation_id, trace_id, payload_json
           FROM events WHERE source_id = ? AND event_id = ?`,
      )
      .get(source, id)
    if (row === undefined) return null
    return {
      sourceId: row.source_id,
      eventId: row.event_id,
      type: row.type,
      privacyClass: row.privacy_class,
      occurredAt: row.occurred_at,
      receivedAt: row.received_at,
      correlationId: row.correlation_id,
      traceId: row.trace_id,
      payload: JSON.parse(row.payload_json),
    }
  }

  /**
   * 每类事件的最新一条：给上下文快照用。
   * 只读本地库，不返回额外字段。
   */
  const latestEvents = (types = []) => {
    const wanted = Array.isArray(types) ? types.filter((type) => typeof type === 'string' && type.length > 0) : []
    if (wanted.length === 0) return []
    const stmt = db.prepare(
      `SELECT type, payload_json, received_at FROM events WHERE type = ? ORDER BY received_at DESC, rowid DESC LIMIT 1`,
    )
    return wanted
      .map((type) => {
        const row = stmt.get(type)
        return row === undefined
          ? null
          : { type: row.type, payload: JSON.parse(row.payload_json), receivedAt: row.received_at }
      })
      .filter((item) => item !== null)
  }

  /** 最近决策（替代内存 50 条）。 */
  const listDecisions = ({ ruleId = null, outcome = null, since = null, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)))
    const conditions = []
    const params = []
    if (typeof ruleId === 'string' && ruleId !== '') {
      conditions.push('rule_id = ?')
      params.push(ruleId)
    }
    if (typeof outcome === 'string' && outcome !== '') {
      conditions.push('outcome = ?')
      params.push(outcome)
    }
    if (Number.isFinite(since)) {
      conditions.push('at >= ?')
      params.push(Math.floor(since))
    }
    const where = conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`
    const rows = db.prepare(`SELECT * FROM decisions${where} ORDER BY seq DESC LIMIT ?`).all(...params, cap)
    return rows.map((row) => ({
      seq: row.seq,
      ruleId: row.rule_id,
      sourceId: row.source_id,
      eventId: row.event_id,
      outcome: row.outcome,
      reason: row.reason,
      mode: row.mode,
      detail: row.detail_json === null ? undefined : JSON.parse(row.detail_json),
      at: row.at,
    }))
  }

  /**
   * 入队一个自动化任务。payload 与事件一样做凭据剔除，避免把密钥写进库。
   * 返回 {id, createdAt}。
   */
  const enqueueJob = ({ jobType, payload = {}, maxAttempts = 3, runAfter = null } = {}) => {
    const type = asNonEmptyString(jobType, 80)
    if (type === null) return { queued: false, error: 'invalid-job-type' }
    const at = now()
    const info = insertJob.run(
      type,
      sanitizePayloadForStorage(payload, 'content'),
      Math.max(1, Math.min(10, Math.floor(maxAttempts))),
      asFiniteNumber(runAfter),
      at,
      at,
    )
    return { queued: true, id: Number(info.lastInsertRowid), createdAt: at }
  }

  /**
   * 认领一条到期任务：queued（或重试到期）→ running，attempts+1。
   * 单进程内用 BEGIN IMMEDIATE 保证不重复认领；多 worker 也安全。
   */
  const claimJob = (workerId = 'worker') => {
    const at = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = db
        .prepare(
          `SELECT * FROM jobs
            WHERE status = 'queued' AND (next_run_at IS NULL OR next_run_at <= ?)
            ORDER BY id LIMIT 1`,
        )
        .get(at)
      if (row === undefined) {
        db.exec('COMMIT')
        return null
      }
      db.prepare(
        `UPDATE jobs SET status = 'running', attempts = attempts + 1, worker_id = ?, claimed_at = ?, updated_at = ? WHERE id = ?`,
      ).run(asNonEmptyString(workerId, 120) ?? 'worker', at, at, row.id)
      db.exec('COMMIT')
      return {
        id: row.id,
        jobType: row.job_type,
        attempts: row.attempts + 1,
        maxAttempts: row.max_attempts,
        payload: JSON.parse(row.payload_json),
        createdAt: row.created_at,
      }
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /** 任务成功：running → succeeded，保存结果摘要。 */
  const completeJob = (id, result = null) => {
    const info = asFiniteNumber(id)
    if (info === null) return false
    const outcome = db
      .prepare(`UPDATE jobs SET status = 'succeeded', result_json = ?, updated_at = ? WHERE id = ? AND status = 'running'`)
      .run(result === null ? null : JSON.stringify(toJsonValue(result)).slice(0, 4000), now(), Math.floor(info))
    return outcome.changes > 0
  }

  /**
   * 任务失败：超过 max_attempts 进 dead（人工重放），否则回 queued 并指数退避。
   * 返回 {status:'queued'|'dead', attempts, nextRunAt}。
   */
  const failJob = (id, { errorCode = 'job-failed', errorMessage = '', backoffMs = 30_000, terminal = false } = {}) => {
    const at = now()
    const row = db.prepare(`SELECT attempts, max_attempts, status FROM jobs WHERE id = ?`).get(Math.floor(asFiniteNumber(id) ?? -1))
    if (row === undefined) return { status: 'missing' }
    // 运行期间被人工取消：不再回到队列，也不覆盖已取消状态。
    if (row.status === 'cancelled') return { status: 'cancelled', attempts: row.attempts }
    const detail = `${errorCode}: ${errorMessage}`.slice(0, 500)
    if (terminal || row.attempts >= row.max_attempts) {
      db.prepare(`UPDATE jobs SET status = 'dead', last_error = ?, updated_at = ? WHERE id = ? AND status = 'running'`).run(detail, at, id)
      return { status: 'dead', attempts: row.attempts }
    }
    const nextRunAt = at + backoffMs * 2 ** Math.max(0, row.attempts - 1)
    db.prepare(`UPDATE jobs SET status = 'queued', last_error = ?, next_run_at = ?, worker_id = NULL, updated_at = ? WHERE id = ? AND status = 'running'`).run(
      detail,
      nextRunAt,
      at,
      id,
    )
    //  raced：状态已不是 running（例如被取消），以数据库现状为准。
    const current = db.prepare(`SELECT status FROM jobs WHERE id = ?`).get(id)?.status
    if (current === 'cancelled') return { status: 'cancelled', attempts: row.attempts }
    return { status: 'queued', attempts: row.attempts, nextRunAt }
  }

  /** 取消任务：queued 或 running → cancelled。运行中的处理器由 worker 负责中止。 */
  const cancelJob = (id) => {
    const jobId = Math.floor(asFiniteNumber(id) ?? -1)
    const outcome = db
      .prepare(`UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('queued', 'running')`)
      .run(now(), jobId)
    return { status: outcome.changes > 0 ? 'cancelled' : 'not-cancellable' }
  }

  /** 人工重放：dead/failed 任务重置为 queued。返回是否改动。 */
  const replayJob = (id) => {
    const at = now()
    const outcome = db
      .prepare(`UPDATE jobs SET status = 'queued', attempts = 0, next_run_at = NULL, last_error = NULL, updated_at = ? WHERE id = ? AND status IN ('dead', 'failed')`)
      .run(at, Math.floor(asFiniteNumber(id) ?? -1))
    return outcome.changes > 0
  }

  // 重启恢复用：找出被 recoverInterrupted 收尾的运行（默认按失败原因）。
  const listInterruptedRuns = ({ errorCode = 'interrupted-by-restart', limit = 10 } = {}) =>
    db
      .prepare('SELECT * FROM runs WHERE status = ? AND error_code = ? ORDER BY started_at ASC LIMIT ?')
      .all('failed', String(errorCode), Math.max(1, Math.min(100, Math.floor(asFiniteNumber(limit) ?? 10))))
      .map(mapRunRow)

  const mapJobRow = (row) => ({
      id: row.id,
      jobType: row.job_type,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      nextRunAt: row.next_run_at,
      lastError: row.last_error,
      payload: JSON.parse(row.payload_json),
      result: row.result_json === null ? undefined : JSON.parse(row.result_json),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })

  const getJob = (id) => {
    const row = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(Math.floor(asFiniteNumber(id) ?? -1))
    return row === undefined ? null : mapJobRow(row)
  }

  const listJobs = ({ status, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows =
      status === undefined
        ? db.prepare(`SELECT * FROM jobs ORDER BY id DESC LIMIT ?`).all(cap)
        : db.prepare(`SELECT * FROM jobs WHERE status = ? ORDER BY id DESC LIMIT ?`).all(String(status), cap)
    return rows.map(mapJobRow)
  }

  /** 开一条 run 账本记录（里程碑 2 最简 Run Ledger）。 */
  const startRun = ({ runId, jobId = null, ruleId = null, eventSourceId = null, eventId = null, mode = 'execute', backend = 'B', promptHash = null, traceId = null } = {}) => {
    const id = asNonEmptyString(runId, 120)
    if (id === null) return { started: false, error: 'invalid-run-id' }
    const at = now()
    insertRun.run(
      id,
      asFiniteNumber(jobId),
      asNonEmptyString(ruleId, 120),
      asNonEmptyString(eventSourceId, 120),
      asNonEmptyString(eventId, 160),
      asNonEmptyString(mode, 20),
      'running',
      asNonEmptyString(backend, 8),
      asNonEmptyString(promptHash, 64),
      asNonEmptyString(traceId, 160),
      at,
    )
    return { started: true, runId: id, startedAt: at }
  }

  /** 结束一条 run：写状态、模型、token 账、输出摘要（不存原文）。 */
  const finishRun = (runId, { status = 'succeeded', provider = null, model = null, inputTokens = 0, outputTokens = 0, outputSummary = null, errorCode = null, latencyMs = null } = {}) => {
    const at = now()
    const outcome = db
      .prepare(
        `UPDATE runs SET status = ?, provider = ?, model = ?, input_tokens = ?, output_tokens = ?, output_summary = ?, error_code = ?, latency_ms = ?, finished_at = ?
          WHERE run_id = ? AND status = 'running'`,
      )
      .run(
        asNonEmptyString(status, 20) ?? 'succeeded',
        asNonEmptyString(provider, 80),
        asNonEmptyString(model, 120),
        Math.max(0, Math.floor(asFiniteNumber(inputTokens) ?? 0)),
        Math.max(0, Math.floor(asFiniteNumber(outputTokens) ?? 0)),
        outputSummary === null ? null : String(outputSummary).slice(0, 500),
        asNonEmptyString(errorCode, 80),
        Math.max(0, Math.floor(asFiniteNumber(latencyMs) ?? 0)),
        at,
        String(runId),
      )
    return outcome.changes > 0
  }

  /** 运行中途的状态迁移（如等待审批），不写结束时间。 */
  const setRunStatus = (runId, status) => {
    const next = asNonEmptyString(status, 20)
    if (next === null) return false
    return db.prepare(`UPDATE runs SET status = ? WHERE run_id = ?`).run(next, String(runId)).changes > 0
  }

  /** 追加一条 run 步骤（模型调用、动作、审批等），seq 自动递增。 */
  const appendRunStep = (runId, { kind, detail = null } = {}) => {
    const id = asNonEmptyString(runId, 120)
    const k = asNonEmptyString(kind, 60)
    if (id === null || k === null) return false
    const seq = (db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM run_steps WHERE run_id = ?`).get(id).n)
    insertRunStep.run(id, seq, k, detail === null ? null : JSON.stringify(toJsonValue(detail)).slice(0, 4000), now())
    return true
  }

  const mapRunRow = (row) => ({
      runId: row.run_id,
      jobId: row.job_id,
      ruleId: row.rule_id,
      eventSourceId: row.event_source_id,
      eventId: row.event_id,
      mode: row.mode,
      status: row.status,
      backend: row.backend,
      provider: row.provider,
      model: row.model,
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      outputSummary: row.output_summary,
      errorCode: row.error_code,
      traceId: row.trace_id,
      latencyMs: row.latency_ms,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
    })

  const listRuns = ({ status = null, ruleId = null, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)))
    const statusFilter = asNonEmptyString(status, 20)
    const ruleFilter = asNonEmptyString(ruleId, 120)
    return db
      .prepare(
        `SELECT * FROM runs WHERE (? IS NULL OR status = ?) AND (? IS NULL OR rule_id = ?)
         ORDER BY started_at DESC LIMIT ?`,
      )
      .all(statusFilter, statusFilter, ruleFilter, ruleFilter, cap)
      .map(mapRunRow)
  }

  /** 单条 run 的详情与步骤（步骤按 seq 升序）。 */
  const getRun = (runId) => {
    const id = asNonEmptyString(runId, 120)
    if (id === null) return null
    const row = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(id)
    return row === undefined ? null : mapRunRow(row)
  }

  const listRunSteps = (runId) => {
    const id = asNonEmptyString(runId, 120)
    if (id === null) return []
    return db
      .prepare('SELECT seq, kind, detail_json, at FROM run_steps WHERE run_id = ? ORDER BY seq')
      .all(id)
      .map((row) => ({ seq: row.seq, kind: row.kind, detail: row.detail_json === null ? null : JSON.parse(row.detail_json), at: row.at }))
  }

  /**
   * 保留期与容量清理：删除过期事件（级联投递）与过期决策，再按容量淘汰最旧事件。
   * 返回 {events, decisions, deliveries} 删除数量。
   */
  const prune = () => {
    const at = now()
    const cutoff = at - retentionMs
    const expiredEvents = db.prepare('DELETE FROM events WHERE received_at < ?').run(cutoff)
    const expiredDeliveries = db.prepare('DELETE FROM event_deliveries WHERE created_at < ?').run(cutoff)
    const expiredDecisions = db.prepare('DELETE FROM decisions WHERE at < ?').run(cutoff)
    // 已结束的任务与 run 账本按同一保留期清理；run_steps 随外键级联删除。
    const expiredJobs = db
      .prepare(`DELETE FROM jobs WHERE status IN ('succeeded', 'dead', 'cancelled') AND updated_at < ?`)
      .run(cutoff)
    const expiredRuns = db
      .prepare(`DELETE FROM runs WHERE status <> 'running' AND COALESCE(finished_at, started_at) < ?`)
      .run(cutoff)
    const expiredEpisodes = db.prepare('DELETE FROM episodes WHERE expires_at IS NOT NULL AND expires_at <= ?').run(at)
    // 审批记录按保留期清理已结算的条目；未结算的审批永不被清理。
    const expiredApprovals = db
      .prepare(`DELETE FROM approvals WHERE status <> 'pending' AND decided_at IS NOT NULL AND decided_at < ?`)
      .run(cutoff)
    const expiredMemories = db.prepare('DELETE FROM memory_profile WHERE expires_at IS NOT NULL AND expires_at <= ?').run(at)
    const expiredInbox = db.prepare("DELETE FROM inbox WHERE status = 'read' AND created_at < ?").run(cutoff)
    // 未读收件箱也设上限：先淘汰低优先级、较旧的条目，避免长期未读无限增长。
    const unreadInbox = db.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status = 'unread'").get().n
    const overflowInbox =
      unreadInbox > maxInboxItems
        ? Number(
            db
              .prepare(
                `DELETE FROM inbox WHERE id IN (
                  SELECT id FROM inbox WHERE status = 'unread' ORDER BY priority ASC, id ASC LIMIT ?
                )`,
              )
              .run(unreadInbox - maxInboxItems).changes,
          )
        : 0
    // 幂等调用表里的原始结果只在重放窗口内有价值，超过保留期一并清理。
    const expiredInvocations = db.prepare('DELETE FROM action_invocations WHERE updated_at < ?').run(cutoff)
    // 每条规则只保留最近 50 个版本：历史回滚需要旧版，但不是无限增长的理由。
    const trimmedRevisions = db
      .prepare(
        `DELETE FROM rule_revisions WHERE rowid IN (
          SELECT rowid FROM (
            SELECT rowid, ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY version DESC) AS rn FROM rule_revisions
          ) WHERE rn > 50
        )`,
      )
      .run()
    let overflowEvents = 0
    const count = db.prepare('SELECT COUNT(*) AS n FROM events').get().n
    if (count > maxEvents) {
      const excess = count - maxEvents
      // 容量淘汰跳过仍有未完成投递的事件：否则高峰流量会悄悄丢掉尚未处理的事件。
      const rows = db
        .prepare(`SELECT source_id, event_id FROM events
          WHERE NOT EXISTS (
            SELECT 1 FROM event_deliveries d
            WHERE d.source_id = events.source_id AND d.event_id = events.event_id
              AND d.status IN ('pending', 'retrying')
          )
          ORDER BY received_at ASC LIMIT ?`)
        .all(excess)
      const del = db.prepare('DELETE FROM events WHERE source_id = ? AND event_id = ?')
      for (const row of rows) {
        del.run(row.source_id, row.event_id)
        overflowEvents += 1
      }
    }
    return {
      events: Number(expiredEvents.changes) + overflowEvents,
      decisions: Number(expiredDecisions.changes),
      deliveries: Number(expiredDeliveries.changes),
      jobs: Number(expiredJobs.changes),
      runs: Number(expiredRuns.changes),
      episodes: Number(expiredEpisodes.changes),
      approvals: Number(expiredApprovals.changes),
      memories: Number(expiredMemories.changes),
      ruleRevisions: Number(trimmedRevisions.changes),
      inbox: Number(expiredInbox.changes) + overflowInbox,
      invocations: Number(expiredInvocations.changes),
    }
  }

  /** 在途任务数：预算判断要把已排队/正在跑的任务算进去，否则事件风暴会超额入队。 */
  const countActiveJobs = ({ jobType = null, since = null, excludeId = null } = {}) => {
    const params = []
    let sql = `SELECT COUNT(*) AS n FROM jobs WHERE status IN ('queued', 'running')`
    if (jobType !== null) {
      sql += ' AND job_type = ?'
      params.push(String(jobType))
    }
    if (since !== null) {
      sql += ' AND created_at >= ?'
      params.push(Math.floor(since))
    }
    if (excludeId !== null) {
      sql += ' AND id <> ?'
      params.push(Math.floor(excludeId))
    }
    return db.prepare(sql).get(...params).n
  }

  const stats = () => {
    const one = (sql) => db.prepare(sql).get().n
    return {
      events: one('SELECT COUNT(*) AS n FROM events'),
      pendingDeliveries: one(`SELECT COUNT(*) AS n FROM event_deliveries WHERE status IN ('pending', 'retrying')`),
      deadDeliveries: one(`SELECT COUNT(*) AS n FROM event_deliveries WHERE status = 'dead'`),
      decisions: one('SELECT COUNT(*) AS n FROM decisions'),
      queuedJobs: one(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'`),
      runningJobs: one(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'`),
      deadJobs: one(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'dead'`),
      runs: one('SELECT COUNT(*) AS n FROM runs'),
      memories: one('SELECT COUNT(*) AS n FROM memory_profile'),
      episodes: one('SELECT COUNT(*) AS n FROM episodes'),
      fts: ftsAvailable,
      schemaVersion: Number(db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get().value),
      filePath,
    }
  }

  const getSetting = (key) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(String(key))
    return row === undefined ? null : row.value
  }

  const setSetting = (key, value) => {
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(String(key), String(value), now())
    return true
  }

  /** 指定时间点之后的用量汇总，用于每日预算（runs 账本按 started_at 统计）。 */
  const usageSince = (sinceMs) => {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS runs,
                COALESCE(SUM(input_tokens), 0) AS inputTokens,
                COALESCE(SUM(output_tokens), 0) AS outputTokens
         FROM runs WHERE started_at >= ?`,
      )
      .get(Math.floor(sinceMs))
    return { runs: Number(row.runs), inputTokens: Number(row.inputTokens), outputTokens: Number(row.outputTokens) }
  }

  /** 规则版本历史：每次 upsert 追加一版，供回滚与审计。 */
  const appendRuleRevision = (rule) => {
    const ruleId = asNonEmptyString(rule?.id, 80)
    if (ruleId === null) return null
    const version = db.prepare(`SELECT COALESCE(MAX(version), 0) + 1 AS n FROM rule_revisions WHERE rule_id = ?`).get(ruleId).n
    db.prepare(`INSERT INTO rule_revisions (rule_id, version, rule_json, at) VALUES (?, ?, ?, ?)`).run(
      ruleId,
      version,
      // 直接序列化：省略值为 undefined 的可选字段，保证回滚时能通过同一套校验。
      JSON.stringify(rule),
      now(),
    )
    return version
  }

  const listRuleRevisions = (ruleId, { limit = 20 } = {}) => {
    const cap = Math.max(1, Math.min(100, Math.floor(limit)))
    return db
      .prepare(`SELECT * FROM rule_revisions WHERE rule_id = ? ORDER BY version DESC LIMIT ?`)
      .all(String(ruleId), cap)
      .map((row) => ({ ruleId: row.rule_id, version: row.version, rule: JSON.parse(row.rule_json), at: row.at }))
  }

  const getRuleRevision = (ruleId, version) => {
    const row = db.prepare(`SELECT * FROM rule_revisions WHERE rule_id = ? AND version = ?`).get(String(ruleId), Math.floor(version))
    return row === undefined
      ? null
      : { ruleId: row.rule_id, version: row.version, rule: JSON.parse(row.rule_json), at: row.at }
  }

  // ---- 记忆 MVP（PRD M5）：资料 kv + Episodes 关键词检索 + 过期遗忘 ----

  const MEMORY_SENSITIVITIES = new Set(['metadata', 'content', 'sensitive'])

  // 调用方可能标错敏感级：值看起来像凭据时只收紧不放松，一律按 sensitive 处理。
  const SECRET_PATTERNS = [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b(?:sk|pk|ghp|gho|ghs|xox[baprs])-[A-Za-z0-9_-]{16,}/,
    /\bBearer\s+[A-Za-z0-9._-]{16,}/i,
    /\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token)\s*[:=]\s*\S{6,}/i,
    /\b[0-9a-f]{32,}\b/i,
    /[A-Za-z0-9+/]{40,}={0,2}/,
  ]

  // PRD M5 验收：敏感字段（验证码/密码/健康类）永不写入画像与情景记忆。
  // 命中即拒绝写入（与声明敏感级无关），凭据形态仍走上面的收紧路径。
  const SENSITIVE_CONTENT_PATTERNS = [
    // 验证码：关键词与 4-8 位数字相邻出现（含中文关键词与 OTP/one-time code）。
    { kind: 'verification-code', re: /(?:验证码|校验码|动态码|\botp\b|one[- ]?time (?:code|password))[\s\S]{0,24}\b\d{4,8}\b|\b\d{4,8}\b[\s\S]{0,24}(?:验证码|校验码|动态码|\botp\b)/i },
    // 密码：中文关键词后跟赋值形态的值。
    { kind: 'password', re: /(?:密码|口令)\s*[:：=]\s*\S{4,}/ },
    // 健康类：出现即视为敏感（血压/血糖/诊断/处方等）。
    { kind: 'health', re: /血压|血糖|血氧|心率|病史|诊断|处方|病历|体检报告|过敏史|\b(?:diagnosis|prescription|medical record)\b/i },
  ]
  const sensitiveContentKind = (text) => {
    for (const { kind, re } of SENSITIVE_CONTENT_PATTERNS) {
      if (re.test(text)) return kind
    }
    return null
  }
  const looksLikeSecret = (text) => SECRET_PATTERNS.some((pattern) => pattern.test(text))

  const setMemory = ({ key, value, sensitivity = 'metadata', source = null, confidence = null, expiresAt = null, origin = 'inferred' } = {}) => {
    const k = asNonEmptyString(key, 120)
    if (k === null) return { ok: false, error: 'invalid-memory-key' }
    if (typeof value !== 'string' || value.length === 0 || value.length > 2000) {
      return { ok: false, error: 'invalid-memory-value' }
    }
    // 敏感字段禁写（PRD M5-F6）：验证码/密码/健康类正文一律拒绝，与声明敏感级无关。
    const sensitiveKind = sensitiveContentKind(value)
    if (sensitiveKind !== null) return { ok: false, error: 'sensitive-content-rejected', kind: sensitiveKind }
    const conf = Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : null
    const expires = Number.isFinite(expiresAt) ? Math.floor(expiresAt) : null
    const declared = MEMORY_SENSITIVITIES.has(sensitivity) ? sensitivity : 'metadata'
    const effective = declared !== 'sensitive' && looksLikeSecret(value) ? 'sensitive' : declared
    // 来源类型（PRD M5-F2）：explicit（用户显式输入）优先于 inferred（模型推断）。
    const originType = origin === 'explicit' ? 'explicit' : 'inferred'
    db.prepare(
      `INSERT INTO memory_profile (key, value, sensitivity, source, updated_at, confidence, expires_at, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, sensitivity = excluded.sensitivity,
         source = excluded.source, updated_at = excluded.updated_at,
         confidence = excluded.confidence, expires_at = excluded.expires_at, origin = excluded.origin`,
    ).run(k, value, effective, source, now(), conf, expires, originType)
    // 变更日志：只记操作与元数据，不复制正文，避免治理日志本身成为泄露面。
    db.prepare('INSERT INTO memory_changes (at, op, key, sensitivity, source, detail_json) VALUES (?, ?, ?, ?, ?, ?)').run(
      now(),
      'set',
      k,
      effective,
      source,
      JSON.stringify({ confidence: conf, expiresAt: expires, origin: originType }),
    )
    return { ok: true, key: k, sensitivity: effective }
  }

  const getMemory = (key) => {
    const row = db.prepare('SELECT * FROM memory_profile WHERE key = ?').get(String(key))
    // 过期记忆视同不存在，读路径不返回，等待 prune 物理清理。
    return row === undefined || (row.expires_at !== null && row.expires_at <= now())
      ? null
      : {
          key: row.key,
          value: row.value,
          sensitivity: row.sensitivity,
          source: row.source,
          updatedAt: row.updated_at,
          confidence: row.confidence,
          expiresAt: row.expires_at,
          origin: row.origin ?? 'inferred',
        }
  }

  const listMemories = ({ limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)))
    return db
      .prepare('SELECT * FROM memory_profile WHERE expires_at IS NULL OR expires_at > ? ORDER BY updated_at DESC LIMIT ?')
      .all(now(), cap)
      .map((row) => ({
        key: row.key,
        value: row.value,
        sensitivity: row.sensitivity,
        source: row.source,
        updatedAt: row.updated_at,
        confidence: row.confidence,
        expiresAt: row.expires_at,
        origin: row.origin ?? 'inferred',
      }))
  }

  const deleteMemory = (key) => {
    const deleted = db.prepare('DELETE FROM memory_profile WHERE key = ?').run(String(key)).changes > 0
    if (deleted) {
      db.prepare('INSERT INTO memory_changes (at, op, key) VALUES (?, ?, ?)').run(now(), 'delete', String(key))
    }
    return deleted
  }

  const listMemoryChanges = ({ limit = 50, key = null } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows =
      key === null
        ? db.prepare('SELECT * FROM memory_changes ORDER BY seq DESC LIMIT ?').all(cap)
        : db.prepare('SELECT * FROM memory_changes WHERE key = ? ORDER BY seq DESC LIMIT ?').all(String(key), cap)
    return rows.map((row) => ({
      seq: row.seq,
      at: row.at,
      op: row.op,
      key: row.key,
      sensitivity: row.sensitivity,
      source: row.source,
      detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
    }))
  }

  /** 按 id 删除 Episode（含 FTS 索引，由触发器同步），用于用户要求遗忘某条记忆。 */
  const deleteEpisode = (id) => db.prepare('DELETE FROM episodes WHERE id = ?').run(String(id)).changes > 0

  const exportMemory = () => ({
    exportedAt: now(),
    profile: listMemories({ limit: 200 }),
    episodes: db
      .prepare('SELECT id, summary, detail_json, source, created_at, expires_at FROM episodes ORDER BY created_at DESC LIMIT 1000')
      .all()
      .map((row) => ({
        id: row.id,
        summary: row.summary,
        detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
        source: row.source,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      })),
  })

  const clearMemory = () => {
    const profile = Number(db.prepare('DELETE FROM memory_profile').run().changes)
    const episodes = Number(db.prepare('DELETE FROM episodes').run().changes)
    db.prepare('INSERT INTO memory_changes (at, op, key, detail_json) VALUES (?, ?, ?, ?)').run(
      now(),
      'clear',
      '*',
      JSON.stringify({ profile, episodes }),
    )
    return { ok: true, profile, episodes }
  }

  const addEpisode = ({ summary, detail = null, source = null, ttlMs = null } = {}) => {
    if (typeof summary !== 'string' || summary.trim() === '' || summary.length > 1000) {
      return { ok: false, error: 'invalid-episode-summary' }
    }
    // 敏感字段禁写（PRD M5-F6）：摘要与详情正文命中验证码/密码/健康类正则即拒绝。
    const detailText = detail === null ? null : JSON.stringify(detail)
    for (const [field, text] of [['summary', summary], ['detail', detailText]]) {
      if (text === null) continue
      const sensitiveKind = sensitiveContentKind(text)
      if (sensitiveKind !== null) return { ok: false, error: 'sensitive-content-rejected', kind: sensitiveKind, field }
    }
    const at = now()
    const id = `ep-${createHash('sha256').update(`${summary}|${at}|${source ?? ''}`).digest('hex').slice(0, 16)}`
    // 显式 TTL 优先；否则用库级保留期（<= 0 表示永不过期）。
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : episodeRetentionMs
    const expiresAt = Number.isFinite(ttl) && ttl > 0 ? at + Math.floor(ttl) : null
    db.prepare(
      `INSERT INTO episodes (id, summary, detail_json, source, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET summary = excluded.summary, detail_json = excluded.detail_json,
         source = excluded.source, created_at = excluded.created_at, expires_at = excluded.expires_at`,
    ).run(id, summary.trim(), detail === null ? null : JSON.stringify(detail).slice(0, 4000), source, at, expiresAt)
    return { ok: true, id }
  }

  /** 关键词检索：LIKE 转义，按时间倒序，自动排除过期条目。 */
  const searchEpisodes = (query, { limit = 10 } = {}) => {
    const q = String(query ?? '').trim()
    if (q === '') return []
    const cap = Math.max(1, Math.min(50, Math.floor(limit)))
    if (ftsAvailable) {
      try {
        // 前缀匹配：中文没有空格分词，整段常是一个 token，前缀命中才符合检索直觉。
        const rows = db
          .prepare(
            `SELECT e.* FROM episodes_fts f JOIN episodes e ON e.rowid = f.rowid
             WHERE episodes_fts MATCH ? AND (e.expires_at IS NULL OR e.expires_at > ?)
             ORDER BY e.created_at DESC LIMIT ?`,
          )
          .all(`"${q.replace(/"/g, '""')}"*`, now(), cap)
        if (rows.length > 0) {
          return rows.map((row) => ({ id: row.id, summary: row.summary, detail: row.detail_json === null ? null : JSON.parse(row.detail_json), source: row.source, createdAt: row.created_at, expiresAt: row.expires_at }))
        }
      } catch {
        /* MATCH 语法不接受这段文本时退回 LIKE。 */
      }
    }
    const pattern = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    return db
      .prepare(
        `SELECT * FROM episodes
         WHERE (summary LIKE ? ESCAPE '\\' OR detail_json LIKE ? ESCAPE '\\')
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(pattern, pattern, now(), cap)
      .map((row) => ({ id: row.id, summary: row.summary, detail: row.detail_json === null ? null : JSON.parse(row.detail_json), source: row.source, createdAt: row.created_at, expiresAt: row.expires_at }))
  }

  /**
   * 技能（可复用操作配方）：同名技能内容变化即升版本并回到 candidate，
   * 必须重新 promote 才恢复 verified；指纹只取步骤摘要，便于比对。
   */
  const skillId = (name) => `skill-${createHash('sha256').update(String(name)).digest('hex').slice(0, 16)}`
  // 适用事件是可选元数据：JSON 损坏时退回空数组，不能因为一条坏记录让技能列表整体失败。
  const parseAppliesTo = (value) => {
    if (typeof value !== 'string' || value === '') return []
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
    } catch {
      return []
    }
  }

  const skillRow = (row) =>
    row === undefined
      ? null
      : {
          id: row.id,
          name: row.name,
          description: row.description,
          version: row.version,
          status: row.status,
          enabled: row.enabled !== 0,
          steps: JSON.parse(row.steps_json),
          appliesTo: parseAppliesTo(row.applies_to),
          pageFingerprint: row.page_fingerprint ?? null,
          fingerprint: row.fingerprint,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }

  const saveSkill = ({ name, description = '', steps = [], appliesTo = [], pageFingerprint = null } = {}) => {
    const id = skillId(name)
    const existing = getSkill(id)
    const stepsJson = JSON.stringify(steps)
    const fingerprint = createHash('sha256').update(stepsJson).digest('hex').slice(0, 16)
    const at = now()
    const version = existing === null ? 1 : existing.version + 1
    db.prepare(
      `INSERT INTO skills (id, name, description, version, status, steps_json, applies_to, page_fingerprint, fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         description = excluded.description,
         version = excluded.version,
         status = 'candidate',
         steps_json = excluded.steps_json,
         applies_to = excluded.applies_to,
         page_fingerprint = excluded.page_fingerprint,
         fingerprint = excluded.fingerprint,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      String(name),
      String(description),
      version,
      stepsJson,
      JSON.stringify(appliesTo),
      pageFingerprint === null ? null : String(pageFingerprint),
      fingerprint,
      at,
      at,
    )
    return { ok: true, id, version, status: 'candidate', fingerprint }
  }

  const getSkill = (id) => skillRow(db.prepare('SELECT * FROM skills WHERE id = ?').get(String(id)))

  // 启停不改变验证状态：停用的已验证技能在解析时视为不可用，重新启用即恢复。
  const setSkillEnabled = (id, enabled) => {
    const info = db.prepare('UPDATE skills SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled === true ? 1 : 0, now(), String(id))
    return info.changes > 0
  }

  const listSkills = ({ status = null, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)))
    const rows =
      status === null
        ? db.prepare('SELECT * FROM skills ORDER BY updated_at DESC LIMIT ?').all(cap)
        : db.prepare('SELECT * FROM skills WHERE status = ? ORDER BY updated_at DESC LIMIT ?').all(status, cap)
    return rows.map(skillRow)
  }

  const promoteSkill = (id) =>
    Number(
      db.prepare("UPDATE skills SET status = 'verified', updated_at = ? WHERE id = ?").run(now(), String(id)).changes,
    ) > 0

  const deleteSkill = (id) => Number(db.prepare('DELETE FROM skills WHERE id = ?').run(String(id)).changes) > 0

  /**
   * 审计链：每条记录把上一条的 hash 纳入自己的 hash 输入，
   * 事后改任何一行都会让后续所有 hash 对不上。
   */
  const AUDIT_GENESIS = '0'.repeat(64)
  const auditEntryLine = (row) =>
    JSON.stringify([
      row.at,
      row.actor,
      row.rule_id ?? null,
      row.run_id ?? null,
      row.step_id ?? null,
      row.action ?? null,
      row.args_digest ?? null,
      row.decision,
      row.approver ?? null,
      row.detail_json ?? null,
    ])
  const auditHash = (prevHash, line) =>
    createHash('sha256').update(`${prevHash}\n${line}`).digest('hex')

  const appendAudit = ({ actor, ruleId, runId, stepId, action, argsDigest, decision, approver, detail } = {}) => {
    const last = db.prepare('SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1').get()
    const prevHash = last === undefined ? AUDIT_GENESIS : last.hash
    const row = {
      at: now(),
      actor: typeof actor === 'string' && actor !== '' ? actor.slice(0, 120) : 'system',
      rule_id: ruleId ?? null,
      run_id: runId ?? null,
      step_id: Number.isInteger(stepId) ? stepId : null,
      action: action ?? null,
      args_digest: argsDigest ?? null,
      decision: typeof decision === 'string' && decision !== '' ? decision : 'unknown',
      approver: approver ?? null,
      detail_json: detail === undefined ? null : JSON.stringify(toJsonValue(detail)),
    }
    const line = auditEntryLine(row)
    const hash = auditHash(prevHash, line)
    const info = db
      .prepare(
        `INSERT INTO audit_log (at, actor, rule_id, run_id, step_id, action, args_digest, decision, approver, detail_json, prev_hash, hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.at,
        row.actor,
        row.rule_id,
        row.run_id,
        row.step_id,
        row.action,
        row.args_digest,
        row.decision,
        row.approver,
        row.detail_json,
        prevHash,
        hash,
      )
    return { seq: Number(info.lastInsertRowid), hash }
  }

  /** 从头重算整条链；返回第一处断点（seq）或 null。 */
  const verifyAudit = () => {
    let prevHash = AUDIT_GENESIS
    let entries = 0
    for (const row of db.prepare('SELECT * FROM audit_log ORDER BY seq ASC').all()) {
      const expected = auditHash(prevHash, auditEntryLine(row))
      if (row.prev_hash !== prevHash || row.hash !== expected) return { ok: false, entries, brokenAt: row.seq }
      prevHash = row.hash
      entries += 1
    }
    return { ok: true, entries, brokenAt: null }
  }

  const listAudit = ({ limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(500, Math.floor(limit)))
    return db
      .prepare('SELECT * FROM audit_log ORDER BY seq DESC LIMIT ?')
      .all(cap)
      .map((row) => ({
        seq: row.seq,
        at: row.at,
        actor: row.actor,
        ruleId: row.rule_id,
        runId: row.run_id,
        stepId: row.step_id,
        action: row.action,
        argsDigest: row.args_digest,
        decision: row.decision,
        approver: row.approver,
        detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
        prevHash: row.prev_hash,
        hash: row.hash,
      }))
  }

  /**
   * 动作幂等占位：同键只允许一次成功执行，重放返回已有结局。
   * 返回 {claimed:true,status:'claimed'} 或 {claimed:false,status,result}。
   */
  const claimInvocation = ({ idempotencyKey, runId, stepId, action, argsDigest } = {}) => {
    if (typeof idempotencyKey !== 'string' || idempotencyKey === '') return { claimed: false, status: 'invalid-key' }
    const at = now()
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO action_invocations (idempotency_key, run_id, step_id, action, args_digest, status, at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'claimed', ?, ?)`,
      )
      .run(idempotencyKey, String(runId ?? ''), Number(stepId ?? 0), String(action ?? ''), String(argsDigest ?? ''), at, at)
    if (Number(info.changes) > 0) return { claimed: true, status: 'claimed' }
    const row = db.prepare('SELECT status, result_json FROM action_invocations WHERE idempotency_key = ?').get(idempotencyKey)
    return {
      claimed: false,
      status: row?.status ?? 'unknown',
      result: row?.result_json === null || row?.result_json === undefined ? undefined : JSON.parse(row.result_json),
    }
  }

  const completeInvocation = (idempotencyKey, { status = 'succeeded', result } = {}) => {
    const info = db
      .prepare('UPDATE action_invocations SET status = ?, result_json = ?, updated_at = ? WHERE idempotency_key = ?')
      .run(
        status,
        result === undefined ? null : JSON.stringify(toJsonValue(result)),
        now(),
        idempotencyKey,
      )
    return Number(info.changes) > 0
  }

  // 审批与执行无法跨进程恢复：重启后在途 run/job 一律按失败收尾，避免幽灵 waiting_approval。
  const recoverInterrupted = (reason = 'interrupted-by-restart', { isReplayable = null } = {}) => {
    const at = now()
    const approvals = db
      .prepare("UPDATE approvals SET status = 'lost', decided_at = ?, detail_json = ? WHERE status = 'pending'")
      .run(at, JSON.stringify({ reason }))
    const runs = db
      .prepare("UPDATE runs SET status = 'failed', error_code = ?, finished_at = ? WHERE status IN ('running','waiting_approval')")
      .run(reason, at)
    const jobs = db
      .prepare("UPDATE jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE status = 'running'")
      .run(reason, at)
    // 未回写的占位默认保留：同一幂等键的重放会被拒绝，宁可失败也不重复副作用。
    // 调用方可以声明哪些动作可以安全重放（例如只读），只有这些占位会被释放。
    let released = 0
    if (typeof isReplayable === 'function') {
      const claimed = db.prepare("SELECT idempotency_key, action FROM action_invocations WHERE status = 'claimed'").all()
      const remove = db.prepare('DELETE FROM action_invocations WHERE idempotency_key = ?')
      for (const row of claimed) {
        if (isReplayable(row.action) === true) released += Number(remove.run(row.idempotency_key).changes)
      }
    }
    return { runs: Number(runs.changes), jobs: Number(jobs.changes), approvals: Number(approvals.changes), released }
  }

  const requestApproval = ({ runId, stepId, action, argsDigest, fingerprint, risk = null, detail = null }) => {
    const info = db
      .prepare(`INSERT INTO approvals (run_id, step_id, action, args_digest, fingerprint, risk, status, requested_at, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
      .run(
        runId,
        stepId,
        action,
        argsDigest,
        fingerprint,
        risk,
        now(),
        detail === null ? null : JSON.stringify(toJsonValue(detail)),
      )
    return Number(info.lastInsertRowid)
  }

  const settleApproval = (id, { status = 'settled', detail = null } = {}) => {
    const info = db
      .prepare("UPDATE approvals SET status = ?, decided_at = ?, detail_json = COALESCE(?, detail_json) WHERE id = ? AND status = 'pending'")
      .run(status, now(), detail === null ? null : JSON.stringify(toJsonValue(detail)), id)
    return Number(info.changes) > 0
  }

  const mapApprovalRow = (row) => ({
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    action: row.action,
    argsDigest: row.args_digest,
    fingerprint: row.fingerprint,
    risk: row.risk ?? null,
    status: row.status,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
    detail: row.detail_json === null ? null : JSON.parse(row.detail_json),
  })

  const getApproval = (id) => {
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(Number(id))
    return row === undefined ? null : mapApprovalRow(row)
  }

  const listApprovals = ({ status = null, runId = null, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    const clauses = []
    const params = []
    if (status !== null) {
      clauses.push('status = ?')
      params.push(status)
    }
    if (runId !== null) {
      clauses.push('run_id = ?')
      params.push(runId)
    }
    const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
    const rows = db.prepare(`SELECT * FROM approvals${where} ORDER BY id DESC LIMIT ?`).all(...params, cap)
    return rows.map(mapApprovalRow)
  }

  const deleteSetting = (key) => Number(db.prepare('DELETE FROM settings WHERE key = ?').run(key).changes) > 0

  // ---- Agent Inbox（PRD M9-F2）：结果的持久落点，客户端不在线时也不丢。 ----
  const addInboxItem = ({ kind, ruleId = null, runId = null, title, body = null, priority = 0 }) => {
    const info = db
      .prepare(
        `INSERT INTO inbox (kind, rule_id, run_id, title, body, priority, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'unread', ?)`,
      )
      .run(
        String(kind).slice(0, 40),
        ruleId === null ? null : String(ruleId).slice(0, 200),
        runId === null ? null : String(runId).slice(0, 200),
        String(title).slice(0, 200),
        body === null ? null : String(body).slice(0, 2000),
        Math.floor(Number(priority) || 0),
        now(),
      )
    return Number(info.lastInsertRowid)
  }

  const listInbox = ({ status = null, q = null, limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    const clauses = []
    const params = []
    if (status !== null) {
      clauses.push('status = ?')
      params.push(status)
    }
    if (typeof q === 'string' && q.trim() !== '') {
      const pattern = `%${q.trim().replace(/[\\%_]/g, '\\$&')}%`
      clauses.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')")
      params.push(pattern, pattern)
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`
    const rows = db
      .prepare(`SELECT * FROM inbox ${where} ORDER BY priority DESC, id DESC LIMIT ?`)
      .all(...params, cap)
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      ruleId: row.rule_id,
      runId: row.run_id,
      title: row.title,
      body: row.body,
      priority: row.priority,
      status: row.status,
      createdAt: row.created_at,
      readAt: row.read_at,
    }))
  }

  const markInboxRead = (id) =>
    Number(db.prepare("UPDATE inbox SET status = 'read', read_at = ? WHERE id = ? AND status = 'unread'").run(now(), Math.floor(Number(id))).changes) > 0

  const countInbox = ({ status = null } = {}) => {
    const row =
      status === null
        ? db.prepare('SELECT COUNT(*) AS n FROM inbox').get()
        : db.prepare('SELECT COUNT(*) AS n FROM inbox WHERE status = ?').get(status)
    return row.n
  }

  const deleteInboxItem = (id) =>
    Number(db.prepare('DELETE FROM inbox WHERE id = ?').run(Math.floor(Number(id))).changes) > 0

  const MAX_AUTOMATION_GRANTS = 100
  const mapAutomationGrant = (row) => ({
    id: row.id,
    ruleId: row.rule_id,
    action: row.action,
    argsDigest: row.args_digest,
    deviceId: row.device_id,
    createdAt: row.created_at,
  })

  const addAutomationGrant = ({ ruleId, action, argsDigest, deviceId = null, createdAt = Date.now() }) => {
    const r = asNonEmptyString(ruleId, 200)
    const a = asNonEmptyString(action, 80)
    const d = asNonEmptyString(argsDigest, 64)
    if (r === null || a === null || d === null) return { ok: false, error: 'invalid-automation-grant' }
    const existing = db.prepare('SELECT id FROM automation_grants WHERE rule_id = ? AND action = ? AND args_digest = ?').get(r, a, d)
    if (existing !== undefined) return { ok: true, id: existing.id, duplicate: true }
    const count = Number(db.prepare('SELECT COUNT(*) AS c FROM automation_grants').get().c)
    if (count >= MAX_AUTOMATION_GRANTS) return { ok: false, error: 'automation-grant-limit-reached' }
    const info = db.prepare('INSERT INTO automation_grants (rule_id, action, args_digest, device_id, created_at) VALUES (?, ?, ?, ?, ?)').run(r, a, d, asNonEmptyString(deviceId, 200), createdAt)
    return { ok: true, id: Number(info.lastInsertRowid), duplicate: false }
  }

  const findAutomationGrant = ({ ruleId, action, argsDigest }) => {
    if (typeof ruleId !== 'string' || typeof action !== 'string' || typeof argsDigest !== 'string') return null
    const row = db.prepare('SELECT * FROM automation_grants WHERE rule_id = ? AND action = ? AND args_digest = ?').get(ruleId, action, argsDigest)
    return row === undefined ? null : mapAutomationGrant(row)
  }

  const listAutomationGrants = ({ limit = 100 } = {}) =>
    db.prepare('SELECT * FROM automation_grants ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100)))
      .map(mapAutomationGrant)

  const revokeAutomationGrant = (id) =>
    Number(db.prepare('DELETE FROM automation_grants WHERE id = ?').run(Math.floor(Number(id))).changes) > 0

  const revokeAutomationGrantsForRule = (ruleId) =>
    Number(db.prepare('DELETE FROM automation_grants WHERE rule_id = ?').run(ruleId).changes)

  /** 反馈草稿（PRD M5-F8）：用户确认前不会产生任何规则或技能效果。 */
  const mapFeedbackDraft = (row) => ({
    id: row.id,
    runId: row.run_id,
    ruleId: row.rule_id,
    kind: row.kind,
    draft: JSON.parse(row.draft_json),
    status: row.status,
    createdAt: row.created_at,
    settledAt: row.settled_at,
  })

  const addFeedbackDraft = ({ id, runId = null, ruleId = null, kind = 'rule', draft, createdAt = now() }) => {
    const ident = asNonEmptyString(id, 80)
    if (ident === null || draft === null || typeof draft !== 'object') return { ok: false, error: 'invalid-feedback-draft' }
    const info = db
      .prepare('INSERT OR IGNORE INTO feedback_drafts (id, run_id, rule_id, kind, draft_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ident, asNonEmptyString(runId, 200), asNonEmptyString(ruleId, 200), asNonEmptyString(kind, 40), JSON.stringify(draft), 'pending', createdAt)
    return { ok: Number(info.changes) > 0, id: ident }
  }

  const getFeedbackDraft = (id) => {
    const row = db.prepare('SELECT * FROM feedback_drafts WHERE id = ?').get(id)
    return row === undefined ? null : mapFeedbackDraft(row)
  }

  const listFeedbackDrafts = ({ status = 'pending', limit = 50 } = {}) => {
    const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
    const rows = status === null
      ? db.prepare('SELECT * FROM feedback_drafts ORDER BY created_at DESC, id DESC LIMIT ?').all(cap)
      : db.prepare('SELECT * FROM feedback_drafts WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?').all(status, cap)
    return rows.map(mapFeedbackDraft)
  }

  const settleFeedbackDraft = (id, status) =>
    Number(db
      .prepare("UPDATE feedback_drafts SET status = ?, settled_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, now(), id).changes) > 0

  const listSettings = () =>
    db.prepare('SELECT key, value FROM settings ORDER BY key').all().map((row) => ({ key: row.key, value: row.value }))

  const close = () => db.close()

  return {
    appendEvent,
    getDelivery,
    claimDeliveries,
    completeDelivery,
    failDelivery,
    replayDeadLetters,
    recordDecision,
    listEvents,
    getEvent,
    latestEvents,
    listDecisions,
    enqueueJob,
    claimJob,
    completeJob,
    failJob,
    replayJob,
    cancelJob,
    getJob,
    listJobs,
    countActiveJobs,
    addInboxItem,
    listInbox,
    markInboxRead,
    countInbox,
    deleteInboxItem,
    addAutomationGrant,
    findAutomationGrant,
    listAutomationGrants,
    revokeAutomationGrant,
    revokeAutomationGrantsForRule,
    addFeedbackDraft,
    getFeedbackDraft,
    listFeedbackDrafts,
    settleFeedbackDraft,
    startRun,
    finishRun,
    setRunStatus,
    appendRunStep,
    listRuns,
    getRun,
    listRunSteps,
    getSetting,
    setSetting,
    deleteSetting,
    listSettings,
    usageSince,
    appendRuleRevision,
    listRuleRevisions,
    getRuleRevision,
    setMemory,
    getMemory,
    listMemories,
    deleteMemory,
    deleteEpisode,
    listMemoryChanges,
    exportMemory,
    clearMemory,
    addEpisode,
    searchEpisodes,
    saveSkill,
    getSkill,
    listSkills,
    promoteSkill,
    deleteSkill,
    setSkillEnabled,
    appendAudit,
    verifyAudit,
    listAudit,
    claimInvocation,
    completeInvocation,
    recoverInterrupted,
    listInterruptedRuns,
    requestApproval,
    settleApproval,
    getApproval,
    listApprovals,
    prune,
    stats,
    close,
  }
}
