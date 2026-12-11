// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * AppMemoryStore — AppMemory 配方沉淀（只存本机 PC，Task 5）
 *
 * 规则（spec §0.2 C1 / §4 / §8）：
 *   - 只存本机 PC（C:\Users\Administrator\.dsh\dsh-mobile-bridge\app-memory），不上云、不随配对下发；
 *   - 不存凭证/密码/验证码/Cookie/token/支付信息；C2 页面不写；
 *   - 原子写（tmp+rename）；一键查看/导出/删除；manual 覆盖不被刷新改写；
 *   - 配方 v2：candidate/verified/uncertain/failed 四态（VerifyLoop 写入）。
 *
 * 纯 Node ESM；注入 dir/fs/now 便于单测。
 */

import { promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const FILE = 'recipes.json'
const TMP = 'recipes.json.tmp'
export const RECIPE_VERSION = 2
const SENSITIVE_KEY = /(password|passwd|pwd|token|secret|cookie|credential|验证码|密码|otp|card|cvv|account_no)/i
// 值层面敏感：凭证类文本不允许写入配方（即使 key 不敏感，如 input_text.text = "密码 123456"）。
const SENSITIVE_VALUE = /(密码|验证码|口令|password\s*[:：]?\s*\S|cvv|银行卡|card\s*number|api[_ -]?key|secret\s*[:：])/i
const STATUSES = new Set(['candidate', 'verified', 'uncertain', 'failed'])
const SOURCES = new Set(['demonstration', 'exploration'])

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const asString = (v, fallback = '') => (typeof v === 'string' ? v : fallback)
const asStringArray = (v) => {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' && x !== '').map(String)
  if (typeof v === 'string' && v !== '') return [v]
  return []
}

/** 禁止写入的敏感字段/值检查（配方不允许含凭证）。 */
export const containsSensitive = (obj) => {
  if (obj === null || typeof obj !== 'object') return false
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY.test(k)) return true
    if (typeof v === 'string' && SENSITIVE_VALUE.test(v)) return true
    if (v && typeof v === 'object' && containsSensitive(v)) return true
  }
  return false
}

/**
 * 规范化 v2 配方：拒绝 v1/敏感数据，收敛字段到 v2 schema。
 * 输入别名：`app`→`package`、`fingerprint`→`pageSignature.fingerprint`。
 * 输出只含 v2 字段（不再写回 app/page/fingerprint/targetBinding）。
 */
export const normalizeRecipe = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  // 直接切 v2：version 缺失或非 2 的旧配方一律拒绝，不做 v1 兼容。
  if (raw.version !== RECIPE_VERSION) return null
  if (containsSensitive(raw)) return null

  const rawSteps = Array.isArray(raw.steps) ? raw.steps : []
  if (rawSteps.length === 0) return null
  const cleanSteps = rawSteps.map((s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null
    const cap = String(s.cap ?? '')
    if (!cap) return null
    const args = s.args && typeof s.args === 'object' && !Array.isArray(s.args) ? clone(s.args) : {}
    return { cap, args }
  }).filter(Boolean)
  if (cleanSteps.length === 0 || cleanSteps.some((s) => containsSensitive(s.args))) return null

  const rawSig = raw.pageSignature && typeof raw.pageSignature === 'object' && !Array.isArray(raw.pageSignature)
    ? raw.pageSignature
    : {}
  const pageSignature = {
    fingerprint: asString(rawSig.fingerprint) || asString(raw.fingerprint),
    resourceIds: asStringArray(rawSig.resourceIds),
    ocrKeywords: asStringArray(rawSig.ocrKeywords),
  }
  if (rawSig.activity && typeof rawSig.activity === 'string') pageSignature.activity = rawSig.activity
  if (containsSensitive(pageSignature)) return null

  const elements = (Array.isArray(raw.elements) ? raw.elements : []).map((el) => {
    if (!el || typeof el !== 'object' || Array.isArray(el)) return null
    const rawSelectors = Array.isArray(el.selectors) ? el.selectors : []
    const selectors = rawSelectors.map((sel) => {
      if (!sel || typeof sel !== 'object' || Array.isArray(sel)) return null
      const by = String(sel.by ?? '')
      const value = String(sel.value ?? '')
      if (!by || !value) return null
      const out = { by, value }
      if (Number.isFinite(sel.matchIndex)) out.matchIndex = sel.matchIndex
      return out
    }).filter(Boolean)
    const role = String(el.role ?? rawSelectors[0]?.by ?? '')
    if (!role) return null
    const out = { role, selectors }
    if (typeof el.visualMark === 'string' && el.visualMark) out.visualMark = el.visualMark
    return out
  }).filter(Boolean)

  const target = raw.target ?? raw.targetBinding ?? null
  const status = STATUSES.has(raw.status) ? raw.status : 'candidate'
  const source = SOURCES.has(raw.source) ? raw.source : 'exploration'
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()
  const updatedAt = Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now()

  const recipe = {
    id: String(raw.id ?? ''),
    version: RECIPE_VERSION,
    package: String(raw.package ?? raw.app ?? ''),
    intent: String(raw.intent ?? ''),
    pageSignature,
    elements,
    steps: cleanSteps,
    status,
    source,
    createdAt,
    updatedAt,
  }
  if (target && typeof target === 'object' && !Array.isArray(target)) recipe.target = clone(target)
  return recipe
}

/** 创建 store（默认写到本机 PC 的 .dsh 目录，可通过 dir 注入）。 */
export const createAppMemoryStore = ({ dir, fs = fsp, now = Date.now, log = () => {} } = {}) => {
  // 回落必须与 lib/skill-store.js 一致：os.homedir()。此前用 HOME||'C:'，
  // Windows 上 HOME 常未设，会把 recipes 写到 C:\.dsh 造成双根分裂（2026-12-11 已合并回 ~/.dsh）。
  const baseDir = dir || path.join(process.env.DSH_PROFILE_DIR || path.join(homedir(), '.dsh'), 'dsh-mobile-bridge', 'app-memory')
  const file = path.join(baseDir, FILE)
  const tmp = path.join(baseDir, TMP)

  const readAll = async () => {
    try {
      const text = await fs.readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      return Array.isArray(parsed) ? parsed : []
    } catch (e) {
      if (e.code === 'ENOENT') return []
      throw e
    }
  }

  const writeAll = async (list) => {
    await fs.mkdir(baseDir, { recursive: true })
    await fs.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8')
    await fs.rename(tmp, file)
  }

  return {
    dir: baseDir,
    /** 写入/更新配方；返回保存后的配方或 null（被拒）。 */
    save: async (raw) => {
      const recipe = normalizeRecipe({ ...raw, createdAt: raw?.createdAt ?? now() })
      if (!recipe || !recipe.id) return null
      const list = await readAll()
      const idx = list.findIndex((r) => r && r.id === recipe.id)
      if (idx >= 0) list[idx] = recipe
      else list.push(recipe)
      await writeAll(list)
      log(`app-memory saved ${recipe.id} (${recipe.status})`)
      return clone(recipe)
    },
    /** 只消费 v2 + verified 配方（供 RecipeMatcher）。 */
    listVerified: async () => (await readAll()).filter((r) => r && r.version === RECIPE_VERSION && r.status === 'verified').map(clone),
    /** 查看全部（管理 UI）。 */
    listAll: async () => (await readAll()).map(clone),
    /** 导出配方（仅本机；导出物仍不含凭证）。 */
    export: async () => ({ exportedAt: now(), recipes: (await readAll()).map(clone) }),
    /** 删除配方（id 或全部）。 */
    remove: async (id) => {
      const list = await readAll()
      if (id === undefined || id === '*') {
        await writeAll([])
        return { removed: list.length }
      }
      const next = list.filter((r) => r && r.id !== id)
      await writeAll(next)
      return { removed: list.length - next.length }
    },
    /** 更新状态（VerifyLoop 用）：candidate/verified/uncertain/failed。 */
    setStatus: async (id, status) => {
      if (!STATUSES.has(status)) return false
      const list = await readAll()
      const r = list.find((x) => x && x.id === id)
      if (!r) return false
      r.status = status
      await writeAll(list)
      return true
    },
  }
}
