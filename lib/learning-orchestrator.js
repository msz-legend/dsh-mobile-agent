// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * LearningOrchestrator — 陌生 App 操作编排（Task 7 核心）
 *
 * 把感知路由 / 配方匹配 / 分级审批 / VerifyLoop 串成一条可审计的决策链。
 * 不实际驱动手机（那是 controlPlane 的事），而是产出"下一步该做什么"的计划 + 审批决策 + 验证方式。
 *
 * 纯逻辑，注入各模块以便测试。
 */

import { chooseStrategy } from './perception-router.js'
import { matchRecipe, sameTarget } from './recipe-matcher.js'
import { decideApproval, contextChanged } from './phase-policy.js'
import { evaluate as verifyEvaluate } from './verify-loop.js'
import { isHighRiskAction } from './phone-control.js'
import { checkPageAllowed } from './blocklist-guard.js'

/**
 * 为一个用户意图决定执行路径。
 * @param {object} ctx
 * @param {object} ctx.profile 设备能力画像
 * @param {Array} ctx.recipes 本机已存配方
 * @param {string} ctx.package 目标 app
 * @param {string} ctx.fingerprint 页面指纹（兼容入口，等价 ctx.pageSignature.fingerprint）
 * @param {object} [ctx.pageSignature] 页面签名 {fingerprint,resourceIds,ocrKeywords}
 * @param {string} ctx.action 主动作
 * @param {object} [ctx.args] 动作参数
 * @param {boolean} [ctx.captureAuthorized] 是否已授权截图
 * @param {boolean} [ctx.pageTextAllowed] 页面是否非敏感（调用方先做 C2 检测）
 * @param {boolean} [ctx.autoAllowGlobal] 全局 approvalTimeoutAutoAllow
 * @returns {object} 决策
 */
export const planStep = (ctx = {}) => {
  // C3 硬禁止：连审批都不给
  if (isHighRiskAction(ctx.action)) {
    return { execute: false, reason: 'c3-forbidden', approval: null }
  }
  // C2 敏感页：禁止学习/上传（包名 + 页面关键词）
  const pageCheck = checkPageAllowed({ packageName: ctx.package, pageText: ctx.pageText ?? '' })
  if (ctx.pageTextAllowed === false || !pageCheck.allowed) {
    return { execute: false, reason: `c2-page-blocked:${pageCheck.reason ?? 'caller'}`, approval: null }
  }

  // 1) 尝试复用已验证 v2 配方（按 package + pageSignature 匹配）。
  //    精确匹配 → 可复用 steps；相似召回 → 只作为 guidance，仍走探索/学习期。
  //    "能否超时自动通过"另由固定对象/上下文判定（Q4），二者不耦合。
  const matched = matchRecipe(ctx.recipes ?? [], {
    package: ctx.package,
    fingerprint: ctx.fingerprint,
    pageSignature: ctx.pageSignature,
  })
  if (matched && matched.similar !== true) {
    const fixedTargetAligned = sameTarget(matched.recipe, ctx.args ?? {})
    const approval = decideApproval({
      phase: 'executing',
      action: ctx.action,
      fromVerifiedRecipe: true,
      // 已学固定对象/页面：fingerprint 精确匹配 且（有固定 target 时）对象一致
      targetLearned: matched.targetLearned && (matched.recipe.target ? fixedTargetAligned : true),
      contextUnchanged: !contextChanged(matched.recipe.target ?? {}, ctx.args ?? {}),
      autoAllowGlobal: ctx.autoAllowGlobal,
    })
    return {
      execute: true,
      reason: 'reuse-verified-recipe',
      recipeId: matched.recipe.id,
      steps: matched.recipe.steps,
      strategy: 'ui-tree',
      approval,
      verify: 'host-evidence',
    }
  }

  // 2) 没有可复用配方：按设备能力选感知策略，进入探索/学习期（强制逐步人工确认）
  const perception = chooseStrategy({
    uiTree: ctx.uiTree ?? '',
    packageName: ctx.package,
    pageText: ctx.pageText ?? '',
    screenshotAuthorized: ctx.captureAuthorized === true || ctx.profile?.screenshot === true,
    needBbox: ctx.needBbox === true,
  })
  const approval = decideApproval({ phase: 'learning', action: ctx.action, autoAllowGlobal: ctx.autoAllowGlobal })
  if (matched && matched.similar === true) {
    return {
      execute: true,
      reason: 'similar-recipe-guidance',
      recipeId: matched.recipe.id,
      strategy: perception.strategy,
      strategyReason: perception.reason,
      guidance: {
        recipeId: matched.recipe.id,
        score: matched.score,
        elements: matched.recipe.elements ?? [],
      },
      approval,
      verify: 'host-evidence',
    }
  }
  return {
    execute: true,
    reason: perception.strategy === 'vision' ? 'explore-with-vision' : perception.strategy === 'ui_tree' ? 'explore-with-ui-tree' : 'explore-manual-fallback',
    strategy: perception.strategy,
    strategyReason: perception.reason,
    approval,
    verify: 'host-evidence',
  }
}

/** 汇总一次执行的验证结论，决定是否把候选配方升级为 verified。 */
export const finalizeLearning = (verification = {}, recipe = {}) => {
  const v = verifyEvaluate(verification)
  if (v.status === 'verified') {
    return { promote: true, status: 'verified', reason: v.reason }
  }
  return { promote: false, status: recipe.status ?? 'candidate', reason: v.reason, needReobserve: v.needReobserve }
}
