// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向四「后训练」的真实开源接入：TRL (SFTTrainer + DPOTrainer)。
 *
 * 输入来自契约层的 SFT/DPO 派生样本（脱敏）：chosen/rejected 预处理成纯文本配对。
 * 模型：.toolchain/models/tiny-llama（4M 参数随机权重 Llama，仅用于跑通训练链路）。
 * 边界：CPU 多 step 训练（SFT 4 steps / DPO 3 steps，seed=0 确定性）+ before/after
 * 偏好 margin 对照（base / afterSft / afterDpo 三点，margin = chosen 与 rejected 的
 * response 平均 logprob 差）。loss 与 margin 数值无收敛含义，只证明后训练链路
 * 可度量地改变偏好排序强度；不是生产模型训练结论。
 *
 * 返回：{ available, ok, tool, version, evidence:{ model, sft, dpo, margin*, torchThreads } }
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MODELS_DIR, runPythonIntegration, TOOLCHAIN } from './toolchain.mjs'

const MODEL_DIR = join(MODELS_DIR, 'tiny-llama')
const WORKDIR = join(TOOLCHAIN, 'tmp', 'trl-out')

const buildInput = (lines) => {
  const sft = []
  const dpo = []
  for (const line of lines) {
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (typeof row.prompt !== 'string' || typeof row.chosen !== 'string') continue
    sft.push({ text: `指令：${row.prompt}\n回答：${row.chosen}` })
    if (typeof row.rejected === 'string') dpo.push({ prompt: row.prompt, chosen: row.chosen, rejected: row.rejected })
  }
  return {
    model: MODEL_DIR,
    workdir: WORKDIR,
    sft: sft.slice(0, 6),
    dpo: dpo.slice(0, 4),
    sftSteps: 4,
    dpoSteps: 3,
    maxLength: 128,
  }
}

/**
 * @param {{ datasetPath?: string, outputPath?: string, timeoutMs?: number }} [options]
 * datasetPath 为契约层生成的 JSONL（SFT/DPO 派生样本）；outputPath 为训练产物的目录。
 */
export const runOss = async ({ datasetPath, timeoutMs = 900_000 } = {}) => {
  const tool = 'TRL SFTTrainer + DPOTrainer'
  if (!existsSync(MODEL_DIR)) {
    return { available: false, ok: false, tool, skipped: 'model-missing: .toolchain/models/tiny-llama' }
  }
  if (!datasetPath || !existsSync(datasetPath)) {
    return { available: false, ok: false, tool, skipped: 'dataset-missing' }
  }
  const lines = readFileSync(datasetPath, 'utf8').split(/\r?\n/).filter(Boolean)
  const payload = buildInput(lines)
  if (payload.sft.length === 0 || payload.dpo.length === 0) {
    return { available: false, ok: false, tool, skipped: 'dataset-empty' }
  }
  const result = runPythonIntegration('post_train_trl.py', payload, { timeoutMs })
  if (!result.available) {
    return { available: false, ok: false, tool, skipped: result.error }
  }
  if (!result.data) {
    return { available: true, ok: false, tool, error: result.error }
  }
  const d = result.data
  return {
    available: true,
    ok: d.ok === true && Number(d.sft?.steps) >= 1 && Number(d.dpo?.steps) >= 1,
    tool,
    version: `torch ${d.tools?.torch ?? '?'} / trl ${d.tools?.trl ?? '?'} / transformers ${d.tools?.transformers ?? '?'}`,
    evidence: {
      model: 'tiny-random-LlamaForCausalLM (CPU, tiny)',
      sft: d.sft,
      dpo: d.dpo,
      marginBefore: d.marginBefore ?? null,
      marginAfterSft: d.marginAfterSft ?? null,
      marginAfterDpo: d.marginAfterDpo ?? null,
      marginDeltaDpo: d.marginDeltaDpo ?? null,
      torchThreads: d.torchThreads ?? null,
      elapsedSec: d.elapsedSec ?? null,
      smokeOnly: true,
      note: 'margin 为偏好强度代理指标，随机小权重模型上只证明链路可度量，不代表生产收益',
    },
  }
}

/** 可独立运行：读 .toolchain/tmp/trl_input.json（若存在）。 */
export const run = async () => runOss()
