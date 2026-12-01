// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * AppMemoryStore — AppMemory 配方沉淀（只存本机 PC，Task 5）
 *
 * 规则（spec §0.2 C1 / §4 / §8）：
 *   - 只存本机 PC（C:\Users\Administrator\.dsh\dsh-mobile-bridge\app-memory），不上云、不随配对下发；
 *   - 不存凭证/密码/验证码/Cookie/token/支付信息；C2 页面不写；
 *   - 原子写（tmp+rename）；一键查看/导出/删除；manual 覆盖不被刷新改写；
 *   - verified/uncertain/failed 三态（VerifyLoop 写入）。
 *
 * 纯 Node ESM；注入 dir/fs/now 便于单测。
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'

const FILE = 'recipes.json'
const TMP = 'recipes.json.tmp'
const SENSITIVE_KEY = /(password|passwd|pwd|token|secret|cookie|credential|验证码|密码|otp|card|cvv|account_no)/i
// 值层面敏感：凭证类文本不允许写入配方（即使 key 不敏感，如 input_text.text = "密码 123456"）。
const SENSITIVE_VALUE = /(密码|验证码|口令|password\s*[:：]?\s*\S|cvv|银行卡|card\s*number|api[_ -]?key|secret\s*[:：])/i

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))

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

/** 规范化配方：去敏感、去截图原图（只留 fingerprint），补状态。 */
export const normalizeRecipe = (raw) => {
  if (!raw || typeof raw !== 'object') return null
  const steps = Array.isArray(raw.steps) ? raw.steps : []
  if (steps.length === 0 || containsSensitive(raw)) return null
  const cleanSteps = steps.map((s) => ({
    cap: String(s.cap ?? ''),
    args: s.args && typeof s.args === 'object' ? clone(s.args) : {},
  })).filter((s) => s.cap !== '')
  if (cleanSteps.length === 0 || cleanSteps.some((s) => containsSensitive(s.args))) return null
  if (raw.fingerprint && typeof raw.fingerprint !== 'string' && containsSensitive(raw.fingerprint)) return null
  // package/target/updatedAt 是 RecipeMatcher 消费字段；app/page/targetBinding/createdAt 保留兼容旧读法。
  // 两套名字共存在同一条记录，保证"学习→沉淀→匹配复用"链路端到端可用。
  const target = raw.target ?? raw.targetBinding ?? null
  return {
    id: String(raw.id ?? ''),
    app: String(raw.app ?? raw.package ?? ''),
    package: String(raw.package ?? raw.app ?? ''),
    page: String(raw.page ?? ''),
    fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint : '',
    intent: String(raw.intent ?? ''),
    steps: cleanSteps,
    status: ['verified', 'uncertain', 'failed'].includes(raw.status) ? raw.status : 'uncertain',
    source: raw.source === 'demonstration' ? 'demonstration' : 'exploration',
    createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now(),
    target: target && typeof target === 'object' ? clone(target) : null,
    targetBinding: target && typeof target === 'object' ? clone(target) : null,
  }
}

/** 创建 store（默认写到本机 PC 的 .dsh 目录，可通过 dir 注入）。 */
export const createAppMemoryStore = ({ dir, fs = fsp, now = Date.now, log = () => {} } = {}) => {
  const baseDir = dir || path.join(process.env.DSH_PROFILE_DIR || path.join(process.env.HOME || 'C:', '.dsh'), 'dsh-mobile-bridge', 'app-memory')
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
    /** 只消费 verified 配方（供 RecipeMatcher）。 */
    listVerified: async () => (await readAll()).filter((r) => r && r.status === 'verified').map(clone),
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
    /** 更新状态（VerifyLoop 用）：verified/uncertain/failed。 */
    setStatus: async (id, status) => {
      if (!['verified', 'uncertain', 'failed'].includes(status)) return false
      const list = await readAll()
      const r = list.find((x) => x && x.id === id)
      if (!r) return false
      r.status = status
      await writeAll(list)
      return true
    },
  }
}
