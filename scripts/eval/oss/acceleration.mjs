// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向二「模型加速与压缩」的真实开源接入：llama.cpp。
 *
 * 输入（本地已下载，不联网）：.toolchain/models/stories15M.gguf（F32, 24.4M 参数）
 * 动作：
 *   1) llama-quantize 将 F32 转成 Q4_0（每次先删旧产物，保证数字来自本次运行）
 *   2) llama-bench 连跑 BENCH_RUNS 轮（每轮 -r REPS_PER_RUN），对每个 (model,n_gen)
 *      的 avg_ts 取跨轮中位数，再算吞吐倍率——单次 bench 抖动大（历史上 tgSpeedup
 *      在 3.75–5.55 之间浮动），中位数更稳。
 *   3) llama-perplexity 质量对照：对 F32 与 Q4_0 各跑一次小语料
 *      （.toolchain/tmp/ppl-sample.txt，~300 词英文叙事，匹配 stories 语料域；
 *      用 -c 128 匹配模型训练上下文，要求语料 token 数 ≥ 2×ctx，故不能太短）。
 *      perplexity 是非门禁项：失败只记 pplError，不影响 ok。
 *   4) 生产尺寸模型（可选，不阻塞）：解析本机 Ollama 的 qwen3:1.7b GGUF blob
 *      （$OLLAMA_MODELS 或 ~/.ollama/models 下 manifests/registry.ollama.ai/library/
 *      qwen3/1.7b → layers 里 mediaType=application/vnd.ollama.image.model 的 digest
 *      → blobs/sha256-<hex>），存在则同参数 llama-bench 跑一轮，产出
 *      evidence.productionModel；缺失或失败则 productionModel:null（本机实测
 *      OLLAMA_MODELS=D:\AI\ollama\models 时 blob 存在）。
 * 证据：体积压缩比、pp/tg 吞吐中位数与倍率、困惑度比、（可选）生产模型吞吐。
 *
 * 边界：工具链与流程的真实接入；stories15M 是玩具模型，生产结论以 productionModel
 * 为准（CPU 4 线程）。若 .toolchain 不存在，返回 available:false，由 run-eval 记录
 * 为未接入，不影响契约层门禁。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { execTool, llamaBin, MODELS_DIR, TOOLCHAIN } from './toolchain.mjs'

const Q4 = join(MODELS_DIR, 'stories15M-q4_0.gguf')
const BENCH_RUNS = 3
const REPS_PER_RUN = 3

// ~300 词英文叙事（stories15M 语料域）；llama-perplexity 要求 token 数 ≥ 2×(-c)，
// -c 128 时下限 256 token，此文本约 430 token，留有余量。
const PPL_SAMPLE = `Once upon a time, in a small village at the edge of a great forest, there lived a girl named Lily. Every morning she walked down the dusty road to the well, carrying two wooden buckets, and every evening she climbed the hill behind her house to watch the sun go down behind the trees.

One day a merchant came to the village with a cart full of colorful cloth and strange machines that could sing. The children gathered around him, and he told them stories of faraway cities where the streets were lit with glass and the ships sailed across seas without shores. Lily listened more closely than anyone, for she had never been farther than the hill.

That night she could not sleep. She thought about the sea, and the singing machines, and the roads that lead beyond the forest. In the morning she packed a small bag, left a note for her mother on the table, and followed the merchant down the dusty road.

The village grew small behind her, and then it was gone. The forest opened, and the world began. She was afraid, but she walked on, because the road was long and she wanted to see what waited at the end of it.

They traveled for many days. The merchant taught her to read the stars and to count the coins in his box, and at night he let her sit close to the fire and ask one question before she slept. She asked about the sea first, then about the glass cities, and last about the machines that sang. The merchant laughed and said that the machines only sang when someone wound them, and that every heart is a machine of that kind, wound by wonder.

When at last they reached a town with a river, Lily stepped off the cart and thanked the merchant. She had not seen the sea, but she had seen enough to know that the world was larger than the hill, and that was a good beginning. She found work in a bakery, learned the names of the birds along the river, and wrote letters home. Each letter ended with the same sentence: the road is long, but I am walking on.
`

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

// 跨轮中位数：过滤非数值后取中点（偶数个取中间两数均值）。
const median = (values) => {
  const vs = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (!vs.length) return null
  const mid = Math.floor(vs.length / 2)
  return vs.length % 2 ? vs[mid] : (vs[mid - 1] + vs[mid]) / 2
}

// llama-perplexity 输出：stderr 末行 "Final estimate: PPL = 42.9148 +/- 10.79"；
// stdout 是递进估计 "[1]35.74,[2]34.04,[3]42.91,"，末位即终值，作兜底。
const parsePpl = ({ stdout, stderr }) => {
  const m = String(stderr ?? '').match(/Final estimate:\s*PPL\s*=\s*([0-9]+(?:\.[0-9]+)?)/)
  if (m) return Number(m[1])
  const all = [...String(stdout ?? '').matchAll(/\[[0-9]+\]([0-9]+(?:\.[0-9]+)?)/g)]
  return all.length ? Number(all.at(-1)[1]) : null
}

// 解析本机 Ollama 的 qwen3:1.7b GGUF blob；不可得（目录/清单/blob 缺失或 JSON 异常）
// 返回 null——该路径是可选项，绝不抛错、不阻塞 hook。
const resolveOllamaQwen3Gguf = () => {
  try {
    const base = process.env.OLLAMA_MODELS || join(homedir(), '.ollama', 'models')
    const manifest = join(base, 'manifests', 'registry.ollama.ai', 'library', 'qwen3', '1.7b')
    if (!existsSync(manifest)) return null
    const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
    const layer = (parsed.layers ?? []).find((l) => l.mediaType === 'application/vnd.ollama.image.model')
    if (!layer?.digest) return null
    const blob = join(base, 'blobs', String(layer.digest).replace(':', '-'))
    return existsSync(blob) ? blob : null
  } catch {
    return null
  }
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
    // 多轮 bench：每轮同时测 F32 与 Q4_0，跨轮对每个 (model,n_gen) 取 avg_ts 中位数。
    const benchArgs = [
      '-m', join(MODELS_DIR, 'stories15M.gguf'),
      '-m', Q4,
      '-p', '64', '-n', '32', '-r', String(REPS_PER_RUN), '-o', 'json',
    ]
    const samples = { f32Pp: [], f32Tg: [], q4Pp: [], q4Tg: [] }
    const allRows = []
    let benchStatusOk = true
    for (let i = 0; i < BENCH_RUNS; i += 1) {
      const r = execTool(bench, benchArgs, { timeoutMs: 600_000 })
      if (r.status !== 0) benchStatusOk = false
      const rows = parseBench(r.stdout)
      allRows.push(...rows)
      samples.f32Pp.push(throughput(rows, 0, 'stories15m.gguf'))
      samples.f32Tg.push(throughput(rows, 32, 'stories15m.gguf'))
      samples.q4Pp.push(throughput(rows, 0, 'q4_0'))
      samples.q4Tg.push(throughput(rows, 32, 'q4_0'))
    }
    const f32Pp = median(samples.f32Pp)
    const f32Tg = median(samples.f32Tg)
    const q4Pp = median(samples.q4Pp)
    const q4Tg = median(samples.q4Tg)
    // 质量对照（非门禁）：失败只记 pplError。
    let pplF32 = null
    let pplQ4 = null
    let pplRatio = null
    let pplError = null
    const pplBin = llamaBin('llama-perplexity.exe')
    if (!pplBin) {
      pplError = 'llama-perplexity.exe-missing'
    } else {
      try {
        const sampleFile = join(TOOLCHAIN, 'tmp', 'ppl-sample.txt')
        mkdirSync(dirname(sampleFile), { recursive: true })
        writeFileSync(sampleFile, PPL_SAMPLE, 'utf8')
        const runPpl = (model) => execTool(pplBin, ['-m', model, '-f', sampleFile, '-c', '128'], { timeoutMs: 600_000 })
        const rF32 = runPpl(join(MODELS_DIR, 'stories15M.gguf'))
        pplF32 = parsePpl(rF32)
        const rQ4 = runPpl(Q4)
        pplQ4 = parsePpl(rQ4)
        if (pplF32 !== null && pplQ4 !== null) {
          pplRatio = Number((pplQ4 / pplF32).toFixed(2))
        } else {
          pplError = String((pplF32 === null ? rF32 : rQ4).stderr || 'perplexity-parse-failed').slice(-240)
        }
      } catch (error) {
        pplError = String(error?.message ?? error).slice(0, 240)
      }
    }
    // 可选：生产尺寸模型 qwen3:1.7b（Ollama GGUF blob）。缺失 → productionModel:null，不阻塞。
    let productionModel = null
    try {
      const blob = resolveOllamaQwen3Gguf()
      if (blob) {
        const pb = execTool(bench, ['-m', blob, '-p', '64', '-n', '32', '-r', String(REPS_PER_RUN), '-o', 'json'], { timeoutMs: 600_000 })
        const pRows = parseBench(pb.stdout)
        const hint = basename(blob).toLowerCase().slice(0, 16) // blobs/sha256-<hex> 文件名前缀
        const pp = throughput(pRows, 0, hint)
        const tg = throughput(pRows, 32, hint)
        if (pp !== null || tg !== null) {
          productionModel = {
            name: 'qwen3:1.7b (Ollama GGUF blob)',
            fileMb: Number((statSync(blob).size / 1048576).toFixed(1)),
            pp64Ts: pp,
            tg32Ts: tg,
          }
        }
      }
    } catch {
      productionModel = null
    }
    const f32Size = statSync(join(MODELS_DIR, 'stories15M.gguf')).size
    const q4Size = statSync(Q4).size
    const ratio = Number((f32Size / q4Size).toFixed(2))
    const tgRatio = f32Tg && q4Tg ? Number((q4Tg / f32Tg).toFixed(2)) : null
    const ok = allRows.length >= 4 && q4Size < f32Size && ratio >= 2 && tgRatio !== null && tgRatio > 1
    return {
      available: true,
      ok,
      tool: 'llama.cpp',
      version: (allRows[0]?.build_number ? `b${allRows[0].build_number}` : null),
      evidence: {
        model: 'stories15M',
        parameters: allRows[0]?.model_n_params ?? null,
        checks: q.status === 0 && benchStatusOk,
        f32Mb: Number((f32Size / 1048576).toFixed(1)),
        q4_0Mb: Number((q4Size / 1048576).toFixed(1)),
        sizeRatio: ratio,
        f32PpTs: f32Pp,
        f32TgTs: f32Tg,
        q4PpTs: q4Pp,
        q4TgTs: q4Tg,
        tgSpeedup: tgRatio,
        benchRuns: BENCH_RUNS,
        repsPerRun: REPS_PER_RUN,
        pplF32,
        pplQ4,
        pplRatio,
        pplError,
        productionModel,
        threads: allRows[0]?.n_threads ?? null,
        cpu: allRows[0]?.cpu_info ?? null,
        command: `llama-quantize F32→Q4_0; llama-bench -p 64 -n 32 -r ${REPS_PER_RUN} ×${BENCH_RUNS} runs (median); llama-perplexity -c 128; llama-bench qwen3-blob (optional)`,
      },
    }
  } catch (error) {
    return { available: true, ok: false, tool: 'llama.cpp', error: String(error?.message ?? error).slice(0, 400) }
  }
}

export const run = async () => runOss()
export const toolchain = TOOLCHAIN
