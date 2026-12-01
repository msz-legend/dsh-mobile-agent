// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * VerifyLoop — host-evidence 三态验证（Task 8）
 *
 * 规则（spec §5/§7）：动作后重观察；成功判定依据 host evidence（UI 树/fingerprint/窗口尺寸变化/错误提示），
 * 不用"模型说做了"；三态 verified/uncertain/failed；窗口变化→旧坐标失效重观察。
 */

const norm = (s) => String(s ?? '')

/**
 * 依据 host evidence 判定一次动作结果。
 * @param {object} ev
 * @param {string} [ev.beforeTree] 动作前 UI 树
 * @param {string} [ev.afterTree] 动作后 UI 树（host 重观察）
 * @param {string} [ev.beforeFingerprint]
 * @param {string} [ev.afterFingerprint]
 * @param {boolean} [ev.windowChanged] 窗口尺寸/旋转/多屏变化
 * @param {string[]} [ev.errors] host 侧错误提示
 * @param {boolean} [ev.modelClaimSuccess] 模型自称成功（仅参考，不作为成功依据）
 * @returns {{status:'verified'|'uncertain'|'failed', reason:string, needReobserve:boolean}}
 */
export const evaluate = (ev = {}) => {
  if (Array.isArray(ev.errors) && ev.errors.length > 0) {
    return { status: 'failed', reason: 'host-error', needReobserve: false }
  }
  if (ev.windowChanged === true) {
    // 窗口变化使旧坐标/旧观察失效，必须重观察，不臆断成功
    return { status: 'uncertain', reason: 'window-changed-reobserve', needReobserve: true }
  }
  const before = norm(ev.beforeTree).trim()
  const after = norm(ev.afterTree).trim()
  const fpBefore = norm(ev.beforeFingerprint).trim()
  const fpAfter = norm(ev.afterFingerprint).trim()
  const treeChanged = before !== '' && after !== '' && before !== after
  const fpChanged = fpBefore !== '' && fpAfter !== '' && fpBefore !== fpAfter
  if (treeChanged || fpChanged) {
    return { status: 'verified', reason: treeChanged ? 'ui-tree-changed' : 'fingerprint-changed', needReobserve: false }
  }
  // 无变化且无错误：不能凭模型自评断言成功
  return {
    status: 'uncertain',
    reason: ev.modelClaimSuccess ? 'model-claim-only-no-host-evidence' : 'no-host-evidence',
    needReobserve: false,
  }
}

/** 重观察后的二次判定：host 确认变化则升级 verified，否则 failed。 */
export const confirmReobserve = (ev = {}) => {
  if (Array.isArray(ev.errors) && ev.errors.length > 0) return { status: 'failed', reason: 'host-error-after-reobserve' }
  const changed = norm(ev.beforeTree) !== norm(ev.afterTree) || norm(ev.beforeFingerprint) !== norm(ev.afterFingerprint)
  return changed ? { status: 'verified', reason: 'confirmed-after-reobserve' } : { status: 'failed', reason: 'no-change-after-reobserve' }
}
