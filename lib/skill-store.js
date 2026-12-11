// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * SkillStore — 确定性操作技能（Skill）的本机存储。
 *
 * 边界：
 *   - Recipe = 怎么操作（观察/示范后的候选经验）；
 *   - Rule   = 什么时候做（事件触发条件）；
 *   - Skill  = 可直接重放的已验证计划（Description 供模型判断，plan 不经过模型）。
 *
 * Skill 只存本机 PC，不随配对下发到手机。只有 status=verified 的 Skill 可被重放。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { homedir } from 'node:os'
import { containsSensitive } from './app-memory-store.js'
import { PHONE_RISK_BY_CAP, validatePlan } from './phone-plan-schema.js'

export const SKILL_VERSION = 1
export const SKILL_STATUSES = Object.freeze(['candidate', 'verified', 'uncertain', 'failed'])
export const VARIABLE_SOURCES = Object.freeze(['caller', 'event.title', 'event.text', 'event.payload'])
/** Explicit variable types. Absent type keeps legacy text semantics and hash. */
export const VARIABLE_TYPES = Object.freeze(['text', 'number'])
export const SKILL_BLOCKED_CAPS = Object.freeze(['make_call', 'send_sms'])

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const PLACEHOLDER = /^\$([A-Za-z_][A-Za-z0-9_]*)$/
const SCREEN_STATES = new Set(['on', 'off', 'dozing', 'unknown'])

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))

export function defaultSkillsPath() {
  const base = process.env.DSH_PROFILE_DIR || path.join(homedir(), '.dsh')
  return path.join(base, 'dsh-mobile-bridge', 'app-memory', 'skills.json')
}

function collectPlaceholders(value, out = new Set()) {
  if (typeof value === 'string') {
    const match = PLACEHOLDER.exec(value)
    if (match) out.add(match[1])
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholders(item, out)
    return out
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) collectPlaceholders(item, out)
  }
  return out
}

/** 生成 Skill 内容哈希，供严格版本匹配与审计使用。 */
export function skillContentHash(skill) {
  const canonical = {
    description: skill.description,
    package: skill.package,
    pageSignature: skill.pageSignature,
    preconditions: skill.preconditions,
    variables: skill.variables,
    plan: skill.plan,
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/** 校验并规范化 Skill。失败返回 {ok:false,error}，成功返回 {ok:true,skill}。 */
export function validateSkill(raw) {
  if (!isPlainObject(raw)) return { ok: false, error: 'skill must be an object' }
  if (raw.version !== SKILL_VERSION) return { ok: false, error: `unsupported skill version: ${raw.version}` }
  if (typeof raw.id !== 'string' || raw.id.trim() === '') return { ok: false, error: 'id must be a non-empty string' }
  if (containsSensitive(raw)) return { ok: false, error: 'skill contains sensitive-looking data' }

  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (description.length < 4 || description.length > 280) return { ok: false, error: 'description must be 4-280 chars' }

  const pkg = typeof raw.package === 'string' ? raw.package.trim() : ''
  if (pkg === '') return { ok: false, error: 'package must be a non-empty string' }

  const rawSig = isPlainObject(raw.pageSignature) ? raw.pageSignature : {}
  const fingerprint = typeof rawSig.fingerprint === 'string' ? rawSig.fingerprint.trim() : ''
  if (fingerprint === '') return { ok: false, error: 'pageSignature.fingerprint is required for strict replay' }
  const resourceIds = Array.isArray(rawSig.resourceIds) ? rawSig.resourceIds.filter((x) => typeof x === 'string') : []
  // anchor: 模式跳过设备端全页指纹比对，改为校验锚点 resourceId 存在；
  // 必须携带非空锚点列表，否则会退化成无校验放行。
  if (fingerprint.startsWith('anchor:') && resourceIds.length === 0) {
    return { ok: false, error: 'anchor: fingerprint requires non-empty pageSignature.resourceIds' }
  }
  const pageSignature = {
    fingerprint,
    resourceIds,
    ocrKeywords: Array.isArray(rawSig.ocrKeywords) ? rawSig.ocrKeywords.filter((x) => typeof x === 'string') : [],
  }
  if (typeof rawSig.activity === 'string' && rawSig.activity !== '') pageSignature.activity = rawSig.activity

  const preconditions = []
  for (const item of Array.isArray(raw.preconditions) ? raw.preconditions : []) {
    if (!isPlainObject(item)) return { ok: false, error: 'preconditions must be objects' }
    if (item.type === 'screen_state') {
      if (!SCREEN_STATES.has(item.value)) return { ok: false, error: 'invalid screen_state precondition' }
      preconditions.push({ type: 'screen_state', value: item.value })
    } else if (item.type === 'foreground_package') {
      if (typeof item.value !== 'string' || item.value.trim() === '') return { ok: false, error: 'invalid foreground_package precondition' }
      preconditions.push({ type: 'foreground_package', value: item.value.trim() })
    } else {
      return { ok: false, error: `unsupported precondition type: ${item.type}` }
    }
  }

  const variables = []
  const seenNames = new Set()
  for (const item of Array.isArray(raw.variables) ? raw.variables : []) {
    if (!isPlainObject(item)) return { ok: false, error: 'variables must be objects' }
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    if (!VARIABLE_NAME.test(name) || seenNames.has(name)) return { ok: false, error: `invalid or duplicate variable: ${name}` }
    const source = typeof item.source === 'string' ? item.source : 'caller'
    if (!VARIABLE_SOURCES.includes(source)) return { ok: false, error: `unsupported variable source: ${source}` }
    const type = item.type === undefined ? 'text' : item.type
    if (!VARIABLE_TYPES.includes(type)) return { ok: false, error: `unsupported variable type: ${type}` }
    let min
    let max
    if (type === 'number') {
      if (item.min !== undefined && (typeof item.min !== 'number' || !Number.isFinite(item.min))) {
        return { ok: false, error: `invalid variable min: ${name}` }
      }
      if (item.max !== undefined && (typeof item.max !== 'number' || !Number.isFinite(item.max))) {
        return { ok: false, error: `invalid variable max: ${name}` }
      }
      if (item.min !== undefined && item.max !== undefined && item.min > item.max) {
        return { ok: false, error: `variable min greater than max: ${name}` }
      }
      min = item.min
      max = item.max
    }
    seenNames.add(name)
    variables.push({
      name,
      source,
      required: item.required !== false,
      // Only store an explicit type: legacy skills omit it, and keeping their
      // variables byte-identical preserves their contentHash / strict replay.
      ...(item.type !== undefined ? { type } : {}),
      ...(min !== undefined ? { min } : {}),
      ...(max !== undefined ? { max } : {}),
      ...(typeof item.maxLength === 'number' && item.maxLength > 0 ? { maxLength: item.maxLength } : {}),
    })
  }

  if (!isPlainObject(raw.plan)) return { ok: false, error: 'plan must be an object' }
  const checkedPlan = validatePlan(raw.plan, { riskByCap: PHONE_RISK_BY_CAP })
  if (!checkedPlan.ok) return { ok: false, error: `invalid plan: ${checkedPlan.error}` }
  const blocked = checkedPlan.plan.steps.find((step) => SKILL_BLOCKED_CAPS.includes(step.cap))
  if (blocked) return { ok: false, error: `skill step blocked by standing policy: ${blocked.cap}` }

  const used = collectPlaceholders(checkedPlan.plan.steps)
  const missing = [...used].filter((name) => !seenNames.has(name))
  if (missing.length > 0) return { ok: false, error: `undeclared variables in plan: ${missing.join(', ')}` }

  const status = SKILL_STATUSES.includes(raw.status) ? raw.status : 'candidate'
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : createdAt
  const skill = {
    id: raw.id.trim(),
    version: SKILL_VERSION,
    status,
    description,
    package: pkg,
    pageSignature,
    preconditions,
    variables,
    plan: checkedPlan.plan,
    sourceRecipeId: typeof raw.sourceRecipeId === 'string' ? raw.sourceRecipeId : undefined,
    createdAt,
    updatedAt,
  }
  if (typeof raw.verificationNote === 'string' && raw.verificationNote !== '') skill.verificationNote = raw.verificationNote.slice(0, 400)
  skill.contentHash = skillContentHash(skill)
  return { ok: true, skill }
}

/** 严格匹配：调用方必须给出与 Skill 完全一致的包名与页面指纹；任何缺失均 fail closed。 */
export function skillMatchesContext(skill, context = {}) {
  const pkg = typeof context.packageName === 'string' ? context.packageName : context.package
  if (typeof pkg !== 'string' || pkg === '') {
    return { ok: false, reason: 'package-required', expected: skill.package }
  }
  if (pkg !== skill.package) return { ok: false, reason: 'package-mismatch', expected: skill.package, actual: pkg }
  if (typeof context.fingerprint !== 'string' || context.fingerprint === '') {
    return { ok: false, reason: 'fingerprint-required', expected: skill.pageSignature.fingerprint }
  }
  if (context.fingerprint !== skill.pageSignature.fingerprint) {
    return { ok: false, reason: 'fingerprint-mismatch', expected: skill.pageSignature.fingerprint, actual: context.fingerprint }
  }
  // SKILL_VERSION is a number; accept a numeric version or its decimal string.
  const actualVersion = typeof context.version === 'string' ? Number(context.version) : context.version
  if (!Number.isInteger(actualVersion) || actualVersion <= 0) {
    return { ok: false, reason: 'version-required', expected: skill.version }
  }
  if (actualVersion !== skill.version) {
    return { ok: false, reason: 'version-mismatch', expected: skill.version, actual: context.version }
  }
  if (typeof context.contentHash !== 'string' || context.contentHash === '') {
    return { ok: false, reason: 'content-hash-required', expected: skill.contentHash }
  }
  if (context.contentHash !== skill.contentHash) {
    return { ok: false, reason: 'content-hash-mismatch', expected: skill.contentHash, actual: context.contentHash }
  }
  // Preconditions are verified authoritatively on the device immediately before
  // execution (SkillReplayPrecheck.kt). Caller-supplied preconditions are not
  // proof of device state, so they are intentionally not compared here.
  return { ok: true }
}

export function createSkillStore({ filePath = defaultSkillsPath(), log = () => {} } = {}) {
  let skills = []
  let loaded = false

  const persist = async () => {
    await mkdir(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp`
    await writeFile(tmp, `${JSON.stringify({ version: 1, skills }, null, 2)}\n`, 'utf8')
    await rename(tmp, filePath)
  }

  const load = async () => {
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8'))
        const candidates = Array.isArray(parsed?.skills) ? parsed.skills : []
        skills = []
        for (const candidate of candidates) {
          const checked = validateSkill(candidate)
          if (!checked.ok) {
            log(`skill-store: skip invalid skill: ${checked.error}`)
            continue
          }
          skills.push(checked.skill)
        }
      } catch (error) {
        log(`skill-store: load failed, starting empty: ${error?.message ?? error}`)
        skills = []
      }
    } else {
      await persist()
    }
    loaded = true
    return skills
  }

  const ensureLoaded = async () => {
    if (!loaded) await load()
  }

  const findIndex = (id) => skills.findIndex((skill) => skill.id === id)

  return {
    filePath,
    load,
    async listAll() {
      await ensureLoaded()
      return skills.map(clone)
    },
    async listRunnable() {
      await ensureLoaded()
      return skills.filter((skill) => skill.status === 'verified').map(clone)
    },
    async get(id) {
      await ensureLoaded()
      const index = findIndex(id)
      return index < 0 ? null : clone(skills[index])
    },
    async save(raw) {
      await ensureLoaded()
      const checked = validateSkill(raw)
      if (!checked.ok) return checked
      const index = findIndex(checked.skill.id)
      if (index >= 0) skills[index] = checked.skill
      else skills.push(checked.skill)
      await persist()
      log(`skill-store saved ${checked.skill.id} (${checked.skill.status})`)
      return { ok: true, skill: clone(checked.skill) }
    },
    async setStatus(id, status) {
      await ensureLoaded()
      if (!SKILL_STATUSES.includes(status)) return { ok: false, error: 'invalid status' }
      const index = findIndex(id)
      if (index < 0) return { ok: false, error: 'skill not found' }
      skills[index] = { ...skills[index], status, updatedAt: Date.now() }
      skills[index].contentHash = skillContentHash(skills[index])
      await persist()
      return { ok: true, skill: clone(skills[index]) }
    },
    async remove(id) {
      await ensureLoaded()
      const before = skills.length
      skills = skills.filter((skill) => skill.id !== id)
      const removed = before - skills.length
      if (removed > 0) await persist()
      return { ok: true, removed }
    },
    async export() {
      await ensureLoaded()
      return { exportedAt: Date.now(), skills: skills.map(clone) }
    },
  }
}
