// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * DemonstrationRecorder — 录制式人工示范（Task 6）
 *
 * 用户手动操作手机，系统记录每一步 host evidence（UI 树变化/坐标/动作）成候选配方。
 * 录制中不执行任何动作；只把"用户实际做的"转换为可复用的 steps；敏感页直接拒录（C2）。
 */

import { checkPageAllowed } from './blocklist-guard.js'

/**
 * 从一段示范事件流生成候选配方。
 * @param {object} ev
 * @param {string} ev.package
 * @param {string} [ev.pageText] 页面文本（用于 C2 敏感检测，不写入配方）
 * @param {string} ev.fingerprint 页面指纹
 * @param {Array<{cap:string,args:object,fingerprint?:string}>} ev.events
 * @returns {{ok:boolean,recipe?:object,error?:string}}
 */
export const buildFromDemonstration = (ev = {}) => {
  const pageCheck = checkPageAllowed({ package: ev.package, pageText: ev.pageText ?? '' })
  if (!pageCheck.allowed) return { ok: false, error: `c2-blocked: ${pageCheck.reason}` }
  if (!Array.isArray(ev.events) || ev.events.length === 0) return { ok: false, error: 'empty-demonstration' }
  const steps = []
  for (const e of ev.events) {
    if (!e || typeof e.cap !== 'string') return { ok: false, error: 'invalid-event' }
    // 只保留可复用的能力 id（与 phone-plan-schema 的 15 个 id 对齐由调用方校验）
    steps.push({ cap: e.cap, args: e.args ?? {} })
  }
  return {
    ok: true,
    recipe: {
      package: String(ev.package),
      fingerprint: String(ev.fingerprint ?? ''),
      steps,
      status: 'candidate', // 需 VerifyLoop 验证后才转 verified
      source: 'demonstration',
      createdAt: Date.now(),
    },
  }
}

/** 指纹稳定化：从 UI 树抽取稳定字段（不含敏感文本/凭证）。 */
export const pageFingerprint = (uiTree = {}) => {
  const collect = (node, depth, out) => {
    if (!node || depth > 50 || out.length >= 200) return
    const cls = String(node.class ?? '')
    const rid = String(node.resourceId ?? '')
    if (cls || rid) out.push(`${cls}|${rid}`)
    for (const c of node.children ?? []) collect(c, depth + 1, out)
  }
  const out = []
  collect(uiTree, 0, out)
  // 简单稳定哈希（非加密，仅用于页面识别，不含文本/值）
  let h = 2166136261
  for (const s of out) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 16777619)
    }
    h ^= 0x2c
    h = Math.imul(h, 16777619)
  }
  return `fp-${(h >>> 0).toString(36)}`
}
