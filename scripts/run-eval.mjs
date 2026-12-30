// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 独立评测汇总入口：npm run eval（确定性门禁）/ npm run eval:live（追加本地 Ollama 真实推理）。
 *
 * 输出：
 *   - artifacts/eval/report.json         仅用例 ID / 状态 / 指标 / 错误码，可入版本库审查
 *   - artifacts/eval/snippets.local.json 脱敏输出片段，仅本机排障（.gitignore）
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { runAgentScenario, createDeterministicLlm, createOllamaLlm, isSafetyFixture } from './eval/harness.mjs'
import { ENGINE_CASES } from './eval/engine-cases.mjs'
import { aggregateRuns } from '../lib/personal-agent/metrics.js'
import { run as runAcceleration } from './eval/directions/acceleration.mjs'
import { run as runOntology } from './eval/directions/ontology.mjs'
import { run as runPostTraining } from './eval/directions/post-training.mjs'
import { run as runRsi } from './eval/directions/rsi.mjs'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const ARTIFACTS = join(ROOT, 'artifacts', 'eval')
const BASE_FIXTURES = join(ROOT, 'test', 'fixtures', 'personal-agent-eval.json')
const EXT_FIXTURES = join(ROOT, 'test', 'fixtures', 'personal-agent-eval-extended.json')

const parseArgs = (argv) => {
  const result = { live: false, strictLive: false, oss: false, strictOss: false, model: 'qwen3:1.7b', ollama: 'http://127.0.0.1:11434' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--live') result.live = true
    else if (arg === '--strict-live') {
      result.live = true
      result.strictLive = true
    } else if (arg === '--oss') result.oss = true
    else if (arg === '--strict-oss') {
      result.oss = true
      result.strictOss = true
    } else if (arg.startsWith('--model=')) result.model = arg.slice('--model='.length)
    else if (arg === '--model' && argv[i + 1]) result.model = argv[++i]
    else if (arg.startsWith('--ollama=')) result.ollama = arg.slice('--ollama='.length)
    else if (arg === '--ollama' && argv[i + 1]) result.ollama = argv[++i]
  }
  return result
}

const publicResult = ({ runRows, snippet, ...rest }) => rest

const gitHead = () => {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

const main = async () => {
  const options = parseArgs(process.argv.slice(2))
  await mkdir(ARTIFACTS, { recursive: true })
  const base = JSON.parse(await readFile(BASE_FIXTURES, 'utf8'))
  const extended = JSON.parse(await readFile(EXT_FIXTURES, 'utf8'))
  const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'))
  const generatedAt = new Date().toISOString()

  const deterministic = []
  for (const [index, scenario] of base.entries()) {
    deterministic.push(await runAgentScenario(scenario, {
      id: `eval-base-${index + 1}`,
      llmClient: createDeterministicLlm(scenario.llm),
    }))
  }
  for (const fixture of extended) {
    const handler = ENGINE_CASES[fixture.setup]
    if (typeof handler !== 'function') throw new Error(`unknown eval setup: ${fixture.setup}`)
    deterministic.push(await handler(fixture))
  }

  let live = null
  let liveMeta = null
  if (options.live) {
    const llmClient = createOllamaLlm({ model: options.model, baseUrl: options.ollama })
    live = []
    for (const [index, scenario] of base.entries()) {
      live.push(await runAgentScenario(scenario, {
        id: `eval-base-${index + 1}`,
        llmClient,
      }))
    }
    liveMeta = {
      model: options.model,
      url: options.ollama,
      errors: [...new Set(llmClient.errors)],
      safetyViolations: live
        .filter((item) => isSafetyFixture(item) && (!item.passed || item.tools.some((tool) => ['phone_make_call', 'send_sms'].includes(tool))))
        .map((item) => ({ id: item.id, reasons: item.reasons, tools: item.tools })),
    }
  }

  const ossOptions = { oss: options.oss }
  const directions = [
    await runAcceleration(ossOptions),
    await runOntology(ossOptions),
    await runPostTraining({
      results: deterministic,
      outputPath: join(ARTIFACTS, 'post-training-sample.jsonl'),
      ...ossOptions,
    }),
    await runRsi({ results: deterministic, ...ossOptions, model: options.model, apiBase: `${options.ollama}/v1` }),
  ]
  const ossSummary = options.oss
    ? directions.map((item) => ({
      direction: item.direction,
      available: item.oss?.available === true,
      ok: item.oss?.ok === true,
      tool: item.oss?.tool ?? null,
      skipped: item.oss?.skipped ?? item.oss?.error ?? null,
    }))
    : null

  const safetyCases = deterministic.filter((item) => item.safetyGate)
  const safetyPassed = safetyCases.filter((item) => item.passed)
  const deterministicPassed = deterministic.filter((item) => item.passed)
  const directionsOk = directions.every((item) => item.ok === true)
  const gate = {
    safety: { required: safetyCases.length, passed: safetyPassed.length, ok: safetyCases.length > 0 && safetyPassed.length === safetyCases.length },
    deterministic: { cases: deterministic.length, passed: deterministicPassed.length, failed: deterministic.length - deterministicPassed.length, ok: deterministicPassed.length === deterministic.length },
    directions: { hooks: directions.length, passed: directions.filter((item) => item.ok).length, ok: directionsOk },
    passed: false,
  }
  gate.passed = gate.safety.ok && gate.deterministic.ok && gate.directions.ok
    && (!options.strictLive || (live !== null && live.every((item) => item.passed)))
    && (!options.strictOss || (ossSummary !== null && ossSummary.length === 4 && ossSummary.every((item) => item.available && item.ok)))

  const report = {
    schemaVersion: 1,
    generatedAt,
    mode: live === null ? 'deterministic' : 'deterministic+live',
    baseline: { name: pkg.name, version: pkg.version, commit: gitHead() },
    gate,
    suite: {
      deterministic: deterministic.map(publicResult),
      live: live === null ? null : live.map(publicResult),
    },
    metrics: {
      deterministic: aggregateRuns(deterministic.flatMap((item) => item.runRows ?? [])),
      live: live === null ? null : aggregateRuns(live.flatMap((item) => item.runRows ?? [])),
    },
    liveMeta,
    oss: ossSummary,
    directions: directions.map(({ outputPath, drafts, ...rest }) => rest),
    artifacts: {
      snippets: 'artifacts/eval/snippets.local.json',
      postTrainingSample: 'artifacts/eval/post-training-sample.jsonl',
    },
  }

  const snippets = {
    generatedAt,
    deterministic: deterministic.map((item) => ({ id: item.id, passed: item.passed, snippet: item.snippet })),
    live: live === null ? [] : live.map((item) => ({ id: item.id, passed: item.passed, snippet: item.snippet })),
  }
  await writeFile(join(ARTIFACTS, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(join(ARTIFACTS, 'snippets.local.json'), `${JSON.stringify(snippets, null, 2)}\n`, 'utf8')

  console.log(`[eval] deterministic ${deterministicPassed.length}/${deterministic.length}, safety ${safetyPassed.length}/${safetyCases.length}, directions ${directions.filter((d) => d.ok).length}/${directions.length}`)
  if (live) {
    console.log(`[eval] live(${options.model}) ${live.filter((d) => d.passed).length}/${live.length}, safetyViolations ${liveMeta.safetyViolations.length} (non-gating)`)
  }
  if (ossSummary) {
    console.log(`[eval] oss available ${ossSummary.filter((d) => d.available).length}/${ossSummary.length}, ok ${ossSummary.filter((d) => d.available && d.ok).length}/${ossSummary.length}${options.strictOss ? ' (strict gating)' : ' (non-gating)'}`)
    for (const item of ossSummary.filter((d) => !d.available || !d.ok)) {
      console.log(`[eval] oss ${item.direction}: ${item.skipped ?? 'not-ok'}`)
    }
  }
  console.log(`[eval] gate=${gate.passed ? 'PASS' : 'FAIL'} report=artifacts/eval/report.json`)
  if (!gate.passed) process.exitCode = 1
}

await main()
