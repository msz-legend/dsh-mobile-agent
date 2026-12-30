// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向二「模型加速与压缩」的真实开源接入：llama.cpp。
 *
 * 输入（本地已下载，不联网）：.toolchain/models/stories15M.gguf（F32, 24.4M 参数）
 * 动作：
 *   1) llama-quantize 将 F32 转成 Q4_0
 *   2) llama-bench 分别测 F32 与 Q4_0 的 pp64 / tg32 吞吐
 * 证据：文件体积压缩比、prompt 处理与 token 生成吞吐比（实测，不是估算）。
 *
 * 边界：这是工具链与流程的真实接入，不是 qwen 生产模型的压缩结论（CPU 4 线程、stories15M）。
 * 若 .toolchain 不存在，返回 available:false，由 run-eval 记录为未接入，不影响契约层门禁。
 */
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { execTool, llamaBin, MODELS_DIR, TOOLCHAIN } from './toolchain.mjs'

const Q4 = join(MODELS_DIR, 'stories15M-q4_0.gguf')

const parseBench = (stdout) => {
  try {
    const parsed = JSON.parse(stdout)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

const throughput = (rows, nGen, modelHint) => {
  const row = rows.find((item) => Number(item.n_gen) === nGen
    && (!modelHint || String(item.model_filename ?? '').toLowerCase().includes(modelHint)))
  return row ? Number(row.avg_ts) : null
}

export const runOss = async () => {
  const f32 = existsSync(join(MODELS_DIR, 'stories15M.gguf'))
  const quantize = llamaBin('llama-quantize.exe')
  const bench = llamaBin('llama-bench.exe')
  if (!f32 || !quantize || !bench) {
    return {
      available: false,
      ok: false,
      tool: 'llama.cpp',
      skipped: 'toolchain-missing: 需要 .toolchain/llama.cpp 与 .toolchain/models/stories15M.gguf',
    }
  }
  try {
    // 新鲜量化：先删旧产物，确保报告数字来自本次运行。
    if (existsSync(Q4)) {
      const { rmSync } = await import('node:fs')
      rmSync(Q4, { force: true })
    }
    const q = execTool(quantize, [join(MODELS_DIR, 'stories15M.gguf'), Q4, 'Q4_0'], { timeoutMs: 600_000 })
    if (q.status !== 0 || !existsSync(Q4)) {
      return { available: true, ok: false, tool: 'llama.cpp', error: (q.stderr || q.stdout).slice(-400) }
    }
    const b = execTool(bench, [
      '-m', join(MODELS_DIR, 'stories15M.gguf'),
      '-m', Q4,
      '-p', '64', '-n', '32', '-r', '2', '-o', 'json',
    ], { timeoutMs: 600_000 })
    const rows = parseBench(b.stdout)
    const f32Size = statSync(join(MODELS_DIR, 'stories15M.gguf')).size
    const q4Size = statSync(Q4).size
    const f32Pp = throughput(rows, 0, 'stories15m.gguf')
    const f32Tg = throughput(rows, 32, 'stories15m.gguf')
    const q4Pp = throughput(rows, 0, 'q4_0')
    const q4Tg = throughput(rows, 32, 'q4_0')
    const ratio = Number((f32Size / q4Size).toFixed(2))
    const tgRatio = f32Tg && q4Tg ? Number((q4Tg / f32Tg).toFixed(2)) : null
    const ok = rows.length >= 4 && q4Size < f32Size && ratio >= 2 && tgRatio !== null && tgRatio > 1
    return {
      available: true,
      ok,
      tool: 'llama.cpp',
      version: (rows[0]?.build_number ? `b${rows[0].build_number}` : null),
      evidence: {
        model: 'stories15M',
        parameters: rows[0]?.model_n_params ?? null,
        checks: q.status === 0 && b.status === 0,
        f32Mb: Number((f32Size / 1048576).toFixed(1)),
        q4_0Mb: Number((q4Size / 1048576).toFixed(1)),
        sizeRatio: ratio,
        f32PpTs: f32Pp,
        f32TgTs: f32Tg,
        q4PpTs: q4Pp,
        q4TgTs: q4Tg,
        tgSpeedup: tgRatio,
        threads: rows[0]?.n_threads ?? null,
        cpu: rows[0]?.cpu_info ?? null,
        command: 'llama-quantize F32→Q4_0; llama-bench -p 64 -n 32 -r 2',
      },
    }
  } catch (error) {
    return { available: true, ok: false, tool: 'llama.cpp', error: String(error?.message ?? error).slice(0, 400) }
  }
}

export const run = async () => runOss()
export const toolchain = TOOLCHAIN
