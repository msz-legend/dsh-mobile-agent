// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * PerceptionRouter — 感知路由（Task 3）
 *
 * 设计（spec §5）：UI 树优先 → fingerprint → 视觉兜底（已授权+非C2）→ 手动兜底。
 * 规则：
 *   - 默认 UI 树优先；UI 树有足够可操作节点时不截图、不上传、不调用云端识图；
 *   - C2 命中（包名黑名单/页面关键词）→ 禁止学习、禁止截图上传（保守不上传）；
 *   - 视觉兜底只在 UI 树不足 + screenshot 已授权 + 明确需要 bbox 时触发；
 *   - 截图/识图结果不落盘、不进配方、不含凭证；
 *   - C4 无法记录的第三方页面 → manual 兜底，不臆测。
 *
 * 纯函数 + 可注入依赖，便于单测；不直接访问网络/存储。
 */

import { checkPageAllowed } from './blocklist-guard.js'

/** UI 树是否"足够可操作"：节点数 >= minNodes 且至少 n 个可点击/可输入节点。 */
export const uiTreeSufficient = (uiTree, { minNodes = 4, minActionable = 1 } = {}) => {
  if (typeof uiTree !== 'string' || uiTree.trim() === '') return false
  let total = 0
  let actionable = 0
  // 兼容紧凑 JSON 与含 clickable/enabled 字段的 UI 树文本
  const clickableHits = (uiTree.match(/clickable"\s*:\s*true/gi) || []).length
  const enabledHits = (uiTree.match(/enabled"\s*:\s*true/gi) || []).length
  const classHits = (uiTree.match(/"class"/g) || []).length
  total = classHits || (uiTree.match(/(Button|EditText|TextView|ImageView|ViewGroup|Layout)/g) || []).length
  actionable = clickableHits + (uiTree.match(/"text"\s*:\s*".+"/g) || []).length + enabledHits
  return total >= minNodes && actionable >= minActionable
}

/**
 * 选择感知策略。
 * @param {object} ctx
 * @param {string} [ctx.uiTree] 当前 UI 树（JSON 文本）
 * @param {string} [ctx.packageName] 当前前台包名
 * @param {string} [ctx.pageText] 页面文本（fingerprint/关键词判定）
 * @param {boolean} [ctx.screenshotAuthorized] 是否已授权截图（API29 MediaProjection 或 API30+）
 * @param {boolean} [ctx.needBbox] 是否确实需要视觉 bbox（自绘控件等）
 * @returns {{strategy:'ui_tree'|'manual'|'vision', reason:string, c2Blocked:boolean}}
 */
export const chooseStrategy = (ctx = {}) => {
  const c2 = checkPageAllowed({
    packageName: ctx.packageName ?? ctx.package ?? '',
    pageText: ctx.pageText ?? ctx.text ?? ctx.uiTree ?? '',
  })

  // C2 优先级最高：禁止学习/上传，走手动兜底，绝不进入 vision
  if (!c2.allowed) {
    return { strategy: 'manual', reason: c2.reason ?? 'c2-blocked', c2Blocked: true }
  }

  if (uiTreeSufficient(ctx.uiTree)) {
    return { strategy: 'ui_tree', reason: 'ui-tree-sufficient', c2Blocked: false }
  }

  // C4：无 UI 树且无截图授权/不需要 bbox → 手动兜底，不臆测
  if (ctx.screenshotAuthorized !== true || ctx.needBbox !== true) {
    const reason = ctx.screenshotAuthorized !== true ? 'screenshot-not-authorized' : 'bbox-not-required'
    return { strategy: 'manual', reason, c2Blocked: false }
  }

  return { strategy: 'vision', reason: 'ui-tree-insufficient-visual-fallback', c2Blocked: false }
}

/** 上传前 C2 复核：vision 策略真正发起截图上传前的最后一道闸。 */
export const allowUploadForPerception = (decision, pageInfo = {}) => {
  if (!decision || decision.strategy !== 'vision' || decision.c2Blocked) return false
  return checkPageAllowed(pageInfo).allowed
}
