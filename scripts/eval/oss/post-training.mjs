// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向四「后训练」的真实开源接入：TRL (SFTTrainer + DPOTrainer)。
 *
 * 输入来自契约层的 SFT/DPO 派生样本（脱敏）：chosen/rejected 预处理成纯文本配对。
 * 模型：.toolchain/models/tiny-llama（4M 参数随机权重 Llama，仅用于跑通训练链路）。
 * 边界：CPU 1 step 功能冒烟，loss 数值无收敛含义；不是生产模型训练结论。
 *
 * 返回：{ available, ok, tool, version, evidence:{ model, sft, dpo, torchThreads } }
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
    sft: sft.slice(0, 2),
    dpo: dpo.slice(0, 1),
    sftSteps: 1,
    dpoSteps: 1,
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
      torchThreads: d.torchThreads ?? null,
      elapsedSec: d.elapsedSec ?? null,
      smokeOnly: true,
    },
  }
}

/** 可独立运行：读 .toolchain/tmp/trl_input.json（若存在）。 */
export const run = async () => runOss()
