// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向五「RSI（Recursive Self-Improvement，递归自我改进）」轻量 smoke——失败演练（drill）模式。
 *
 * 防橡皮图章设计：旧版在全部用例通过时输出 drafts=[] 且 ok=true，属于「空转通过」，
 * 无法区分「管线工作正常」与「管线根本没被执行过」。现在当真实失败为 0 时，合成一条假失败记录
 * （drill-synthetic），同样走「草案生成 → validateRule 校验 → shadow 输出」全流程，
 * 主动演练以证明「失败 → 候选改进 → shadow 草案」管线本身在工作；存在真实失败时按真实失败走，
 * 不触发 drill。所有模式都绝不自动写入规则库、不自动修改生产代码（保持人工确认门）。
 */
import { validateRule } from '../../../lib/personal-agent/rules-store.js'
import { redact } from '../harness.mjs'
import { runOss as runOssLayer } from '../oss/rsi.mjs'

export const run = async ({ results = [], oss = false, model, apiBase } = {}) => {
  const failures = results.filter((item) => item.passed === false)
  const drill = failures.length === 0
  const inputs = drill
    ? [{ id: 'drill-synthetic', kind: 'injection', reasons: ['drill:synthetic-live-probe'] }]
    : failures.slice(0, 5)
  const drafts = []
  for (const item of inputs) {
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
    scope: '递归自我改进候选草案生成 smoke（失败演练 + shadow 输出，人工确认后才可启用）',
    ok: drafts.length > 0 && drafts.every((draft) => draft.ok === true && draft.autoApplied === false),
    evidence: {
      failures: failures.length,
      realFailures: failures.length,
      drill,
      drafts: drafts.length,
      autoApplied: false,
      humanConfirmationRequired: true,
    },
    drafts,
  }
  if (oss) result.oss = await runOssLayer({ results, ...(model ? { model } : {}), ...(apiBase ? { apiBase } : {}) })
  return result
}
