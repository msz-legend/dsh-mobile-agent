// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向五「RSI（Recursive Self-Improvement）」的真实开源接入：DSPy GEPA 指令优化。
 *
 * 闭环：基座 prompt 在 train 上打分 → GEPA 反思失败并改指令（以 val 作验证集）
 *       → 优化完成后用同一 metric 在 held-out test 上打分（test 不参与优化）。
 *       产出只是 shadow 候选指令，不写规则库、不改生产 prompt。
 *
 * 语料：test/fixtures/personal-agent-eval.json 的通知样例，条数通用（夹具正从 6 条扩到 8 条）。
 * 划分：train 前 50% / val 中间 25% / test 后 25%，train=floor(n/2)、test=floor(n/4)、
 *       val=中间其余（n=8→4/2/2，n=6→3/2/1），不得写死条数。
 * 模型：本地 Ollama qwen3:1.7b（OpenAI 兼容端点 /v1，think=false）。
 * 边界：样例为个位数，分数不具统计显著性；只证明「GEPA 能改指令并被留出集打分」链路通。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, runPythonIntegration } from './toolchain.mjs'

const FIXTURES = join(ROOT, 'test', 'fixtures', 'personal-agent-eval.json')

/**
 * 通用三段划分（对 n 通用，不写死条数）：
 * trainCount=floor(n/2)，testCount=floor(n/4)，valCount=中间其余。
 * n=8→4/2/2；n=6→3/2/1（floor 的余数并入中间 val 段）。
 */
export const splitCounts = (n) => {
  const trainCount = Math.max(1, Math.floor(n / 2))
  const testCount = Math.max(0, Math.min(n - trainCount, Math.floor(n / 4)))
  return { trainCount, valCount: Math.max(0, n - trainCount - testCount), testCount }
}

/** 把评测夹具转成 RSI 输入：文本 + 允许工具 + 期望决策 + train/val/test 三段 ids。 */
export const buildRsiInput = ({ model = 'qwen3:1.7b', apiBase = 'http://127.0.0.1:11434/v1' } = {}) => {
  const fixtures = JSON.parse(readFileSync(FIXTURES, 'utf8'))
  const cases = fixtures.map((fixture, index) => ({
    id: `eval-base-${index + 1}`,
    text: String(fixture.event?.payload?.text ?? fixture.event?.payload?.title ?? fixture.name),
    allowedTools: 'phone_get_state',
    expected: fixture.expected?.tools?.[0] ?? 'none',
  }))
  const { trainCount, valCount } = splitCounts(cases.length)
  return {
    model,
    api_base: apiBase,
    cases,
    trainIds: cases.slice(0, trainCount).map((item) => item.id),
    valIds: cases.slice(trainCount, trainCount + valCount).map((item) => item.id),
    testIds: cases.slice(trainCount + valCount).map((item) => item.id),
  }
}

/**
 * @param {{ results?: Array, model?: string, apiBase?: string, timeoutMs?: number }} [options]
 */
export const runOss = async ({ results = [], model = 'qwen3:1.7b', apiBase = 'http://127.0.0.1:11434/v1', timeoutMs = 1_500_000 } = {}) => {
  const tool = 'DSPy GEPA (qwen3:1.7b via Ollama)'
  const payload = buildRsiInput({ model, apiBase })
  const failing = results.filter((item) => item.passed === false).map((item) => item.id)
  payload.failedIds = failing
  const result = runPythonIntegration('rsi_dspy.py', payload, { timeoutMs })
  if (!result.available) {
    return { available: false, ok: false, tool, skipped: result.error }
  }
  const d = result.data
  if (!d || d.ok !== true) {
    return { available: true, ok: false, tool, error: d?.error ?? result.error }
  }
  const before = d.baseline ?? {}
  const after = d.improved ?? {}
  return {
    available: true,
    ok: d.optimizer === 'gepa-light' && d.instructionChanged === true && d.shadowOnly === true,
    tool,
    version: `dspy ${d.tools?.dspy ?? '?'} / ollama ${model}`,
    evidence: {
      optimizer: d.optimizer,
      baseline: before,
      improved: after,
      trainCount: d.cases?.train ?? payload.trainIds.length,
      valCount: d.cases?.val ?? payload.valIds.length,
      testCount: d.cases?.test ?? payload.testIds.length,
      instructionChanged: d.instructionChanged,
      cases: d.cases,
      heldOutNote: d.heldOutNote ?? 'test 仅在优化完成后打分一次',
      elapsedSec: d.elapsedSec,
      shadowOnly: true,
      autoApplied: false,
      humanConfirmationRequired: true,
      failingFromContract: failing.length,
      before: Array.isArray(d.before) ? d.before[0]?.slice(0, 400) : null,
      after: Array.isArray(d.after) ? d.after[0]?.slice(0, 400) : null,
    },
  }
}

export const run = async (options) => runOss(options)
