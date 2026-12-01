// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * DemonstrationRecorder — 录制式人工示范（Task 6）
 *
 * 用户手动操作手机，系统记录每一步 host evidence（UI 树变化/坐标/动作）成 v2 候选配方。
 * 录制中不执行任何动作；只把"用户实际做的"转换为可复用的 steps；敏感页直接拒录（C2）。
 */

import { checkPageAllowed } from './blocklist-guard.js'
import { containsSensitive } from './app-memory-store.js'

const RECIPE_VERSION = 2
const SENSITIVE_TEXT = /(密码|验证码|口令|password|passwd|pwd|token|secret|cookie|credential|cvv|银行卡|card\s*number|api[_ -]?key|otp)/i
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)))
const asString = (v, fallback = '') => (typeof v === 'string' ? v : fallback)
const asArray = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x !== '').map(String) : [])

const normalizeSelectors = (value) => {
  const raw = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : []
  return raw.map((s) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null
    const by = String(s.by ?? '')
    const val = String(s.value ?? '')
    if (!by || !val) return null
    const out = { by, value: val }
    if (Number.isFinite(s.matchIndex)) out.matchIndex = s.matchIndex
    return out
  }).filter(Boolean)
}

const isUsefulKeyword = (token) => {
  if (!token || token.length > 24) return false
  if (/^\d+$/u.test(token)) return false
  if (SENSITIVE_TEXT.test(token)) return false
  if (token.includes('@')) return false
  if (/^[a-f0-9]{16,}$/iu.test(token)) return false
  return true
}

const keywordTokens = (text) => String(text ?? '')
  .split(/[\s,;:：|/\\\[\]{}()"'<>]+/u)
  .map((t) => t.trim())
  .filter(isUsefulKeyword)

const parseTree = (uiTree) => {
  if (typeof uiTree === 'string') {
    try { return JSON.parse(uiTree) } catch { return {} }
  }
  return uiTree
}

/** 从 UI 树抽取稳定页面签名：class/resourceId 集合用于指纹，text 仅作关键词。 */
export const buildPageSignature = (uiTreeInput = {}) => {
  const uiTree = parseTree(uiTreeInput)
  const markers = []
  const keywords = []
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 50 || markers.length >= 200) return
    const cls = asString(node.class ?? node.type)
    const rid = asString(node.resourceId ?? node['resource-id'] ?? node.id)
    if (cls) markers.push(`class:${cls}`)
    if (rid) markers.push(`rid:${rid}`)
    for (const t of [node.text, node['content-desc'], node.contentDescription]) {
      for (const kw of keywordTokens(t)) keywords.push(kw)
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child, depth + 1)
  }
  visit(uiTree, 0)

  const resourceIds = [...new Set(markers.filter((m) => m.startsWith('rid:')).map((m) => m.slice(4)))].sort()
  const classMarkers = [...new Set(markers.filter((m) => m.startsWith('class:')))].sort()
  const stable = [...classMarkers, ...resourceIds.map((r) => `rid:${r}`)]

  // 简单稳定哈希（非加密，仅用于页面识别；与 text/value 无关）。
  let h = 2166136261
  for (const s of stable) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    h ^= 0x2c
    h = Math.imul(h, 16777619)
  }
  const fingerprint = `fp-${(h >>> 0).toString(36)}`
  const uniqueKeywords = [...new Set(keywords)].sort()
  return { fingerprint, resourceIds, ocrKeywords: uniqueKeywords }
}

/** 兼容旧测试/旧调用：只取指纹。 */
export const pageFingerprint = (uiTree = {}) => buildPageSignature(uiTree).fingerprint

/** pageSignature 别名（导出名按调用方习惯二选一）。 */
export const pageSignature = buildPageSignature

/**
 * 从一段示范事件流生成 v2 候选配方。
 * @param {object} ev
 * @param {string} ev.package
 * @param {string} [ev.pageText] 页面文本（用于 C2 敏感检测，不写入配方）
 * @param {string} [ev.fingerprint] 页面指纹（别名，会包成 pageSignature.fingerprint）
 * @param {object} [ev.pageSignature] 页面签名 {fingerprint,resourceIds,ocrKeywords,activity?}
 * @param {string} [ev.intent] 用户意图
 * @param {Array<{cap:string,args:object,fingerprint?:string,pageSignature?:object}>} ev.events
 * @returns {{ok:boolean,recipe?:object,error?:string}}
 */
export const buildFromDemonstration = (ev = {}) => {
  const rawEvents = Array.isArray(ev.events) ? ev.events : []
  const eventSig = rawEvents.find((e) => e && e.pageSignature && typeof e.pageSignature === 'object')?.pageSignature
  const sigInput = ev.pageSignature && typeof ev.pageSignature === 'object' ? ev.pageSignature : eventSig
  const eventFp = rawEvents.find((e) => e && typeof e.fingerprint === 'string')?.fingerprint
  const fingerprintInput = asString(ev.fingerprint) || asString(eventFp)

  const sigPageText = asArray(sigInput?.ocrKeywords).join(' ')
  const pageCheck = checkPageAllowed({
    packageName: ev.package ?? ev.app,
    pageText: [ev.pageText, sigPageText].filter(Boolean).join(' '),
  })
  if (!pageCheck.allowed) return { ok: false, error: `c2-blocked: ${pageCheck.reason}` }
  if (containsSensitive(ev)) return { ok: false, error: 'sensitive-data-rejected' }
  if (rawEvents.length === 0) return { ok: false, error: 'empty-demonstration' }

  const steps = []
  const elements = []
  const seen = new Set()
  for (const e of rawEvents) {
    if (!e || typeof e.cap !== 'string' || !e.cap) return { ok: false, error: 'invalid-event' }
    // 只保留可复用的能力 id（与 phone-plan-schema 的 15 个 id 对齐由调用方校验）；swipe 等手势同样入 steps。
    const args = e.args && typeof e.args === 'object' && !Array.isArray(e.args) ? clone(e.args) : {}
    steps.push({ cap: e.cap, args })

    const selectors = normalizeSelectors(e.args?.selector ?? e.args?.selectors ?? e.selector ?? e.selectors)
    if (selectors.length === 0) continue
    const role = asString(e.args?.role) || asString(e.role) || selectors[0].by || e.cap
    const el = { role, selectors }
    const visualMark = asString(e.args?.visualMark) || asString(e.visualMark)
    if (visualMark) el.visualMark = visualMark
    const key = JSON.stringify(el)
    if (!seen.has(key)) {
      seen.add(key)
      elements.push(el)
    }
  }

  const extracted = ev.uiTree ? buildPageSignature(ev.uiTree) : null
  const signature = sigInput
    ? {
        fingerprint: asString(sigInput.fingerprint) || fingerprintInput || extracted?.fingerprint || '',
        resourceIds: asArray(sigInput.resourceIds),
        ocrKeywords: asArray(sigInput.ocrKeywords),
      }
    : extracted || { fingerprint: fingerprintInput, resourceIds: [], ocrKeywords: [] }
  if (!signature.resourceIds.length && extracted?.resourceIds.length) signature.resourceIds = extracted.resourceIds
  if (!signature.ocrKeywords.length && extracted?.ocrKeywords.length) signature.ocrKeywords = extracted.ocrKeywords
  if (typeof sigInput?.activity === 'string' && sigInput.activity) signature.activity = sigInput.activity

  const createdAt = Number.isFinite(ev.createdAt) ? ev.createdAt : Date.now()
  const recipe = {
    id: String(ev.id ?? ''),
    version: RECIPE_VERSION,
    package: String(ev.package ?? ev.app ?? ''),
    intent: String(ev.intent ?? ''),
    pageSignature: signature,
    elements,
    steps,
    status: 'candidate', // 需 VerifyLoop 验证后才转 verified
    source: 'demonstration',
    createdAt,
    updatedAt: Number.isFinite(ev.updatedAt) ? ev.updatedAt : createdAt,
  }
  if (ev.target && typeof ev.target === 'object' && !Array.isArray(ev.target)) recipe.target = clone(ev.target)
  return { ok: true, recipe }
}
