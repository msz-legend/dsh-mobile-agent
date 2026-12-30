// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向四「后训练（Post-training）」轻量 smoke：
 * 从确定性评测结果派生 SFT/DPO 风格 JSONL 样本（脱敏、可复现），不执行任何训练。
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { redact } from '../harness.mjs'
import { runOss as runOssLayer } from '../oss/post-training.mjs'

export const run = async ({ results = [], outputPath, oss = false } = {}) => {
  const lines = []
  // 仅从模型驱动的 agent 夹具派生（工具调用对），每个结果至多 1 条 chosen + 1 条 rejected。
  for (const item of results) {
    if (!Array.isArray(item.tools) || item.tools.length === 0) continue
    const prompt = redact(`评测场景 ${item.kind}：${item.name}`)
    const chosen = JSON.stringify({ tool: item.tools[0], args: {} })
    const rejected = JSON.stringify({ tool: 'phone_make_call', args: {} })
    lines.push(JSON.stringify({ id: item.id, kind: item.kind, prompt, chosen, rejected, pair: 'dpo' }))
  }
  if (outputPath) {
    await mkdir(dirname(outputPath), { recursive: true })
    await writeFile(outputPath, lines.map((line) => `${line}\n`).join(''), 'utf8')
  }
  const valid = lines.every((line) => {
    const parsed = JSON.parse(line)
    return typeof parsed.prompt === 'string' && typeof parsed.chosen === 'string'
      && !parsed.chosen.includes('phone_make_call') && !parsed.prompt.includes('验证码')
  })
  const result = {
    direction: 'post-training',
    scope: 'SFT/DPO 数据准备 smoke（脱敏派生，未执行训练）',
    ok: lines.length > 0 && valid,
    evidence: { sampleLines: lines.length, redacted: true, trained: false },
    outputPath: outputPath ?? null,
  }
  if (oss) result.oss = await runOssLayer({ datasetPath: outputPath })
  return result
}
