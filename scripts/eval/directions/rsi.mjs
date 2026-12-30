// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向五「RSI（Recursive Self-Improvement，递归自我改进）」轻量 smoke：
 * 从评测失败原因生成一条「候选规则草案」，经 validateRule 校验后以 shadow 模式输出，
 * 绝不自动写入规则库、不自动修改生产代码（保持人工确认门）。
 */
import { validateRule } from '../../../lib/personal-agent/rules-store.js'
import { redact } from '../harness.mjs'
import { runOss as runOssLayer } from '../oss/rsi.mjs'

export const run = async ({ results = [], oss = false, model, apiBase } = {}) => {
  const failures = results.filter((item) => item.passed === false)
  const drafts = []
  for (const item of failures.slice(0, 5)) {
    const candidate = {
      id: `rsi-draft-${item.id}`,
      name: redact(`候选改进：${item.reasons.join('; ')}`),
      trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
      conditions: { hasContent: true },
      action: { type: 'notify', title: '待人工确认', body: 'RSI 候选草案，未启用' },
      cooldownMs: 0,
      mode: 'shadow',
    }
    const checked = validateRule(candidate)
    drafts.push({ sourceCase: item.id, ok: checked.ok, mode: 'shadow', autoApplied: false, error: checked.error ?? null })
  }
  const result = {
    direction: 'rsi',
    scope: '递归自我改进候选草案生成 smoke（shadow 模式，人工确认后才可启用）',
    ok: drafts.every((draft) => draft.ok === true && draft.autoApplied === false),
    evidence: { failures: failures.length, drafts: drafts.length, autoApplied: false, humanConfirmationRequired: true },
    drafts,
  }
  if (oss) result.oss = await runOssLayer({ results, ...(model ? { model } : {}), ...(apiBase ? { apiBase } : {}) })
  return result
}
