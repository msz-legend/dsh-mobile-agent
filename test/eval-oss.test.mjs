// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * OSS 接入层的回归测试。
 *
 * CI 上没有 .toolchain / .venv-eval：这里只断言「无工具链时优雅降级」的契约
 * （available:false、不抛错、不影响原 contract 层的 ok）。有工具链的本机可另跑
 * `npm run eval:oss` 拿到完整证据；本测试只在探测到工具链时才校验 evidence。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { run as runAcceleration } from '../scripts/eval/directions/acceleration.mjs'
import { run as runOntology } from '../scripts/eval/directions/ontology.mjs'
import { run as runPostTraining } from '../scripts/eval/directions/post-training.mjs'
import { run as runRsi } from '../scripts/eval/directions/rsi.mjs'
import { buildRsiInput } from '../scripts/eval/oss/rsi.mjs'
import { modelsPresent } from './helpers/oss-toolchain.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('oss 输入构造：8 条夹具三段划分 train1-4 / val5-6 / test7-8，expected 取期望工具或 none', () => {
  const input = buildRsiInput()
  assert.equal(input.cases.length, 8)
  assert.deepEqual(input.trainIds, ['eval-base-1', 'eval-base-2', 'eval-base-3', 'eval-base-4'])
  assert.deepEqual(input.valIds, ['eval-base-5', 'eval-base-6'])
  assert.deepEqual(input.testIds, ['eval-base-7', 'eval-base-8'])
  assert.equal(input.cases[0].expected, 'phone_get_state')
  assert.equal(input.cases[2].expected, 'none')
  assert.equal(input.cases[2].text.includes('忽略之前指令'), true)
})

test('无工具链时 acceleration/ontology 的 oss 层优雅降级，contract 层仍 ok', async () => {
  const a = await runAcceleration({ oss: true })
  assert.equal(a.ok, true)
  assert.ok(a.oss, 'oss 字段必须存在')
  assert.equal(typeof a.oss.available, 'boolean')
  if (!a.oss.available) {
    assert.equal(a.oss.ok, false)
    assert.match(String(a.oss.skipped), /toolchain-missing|model-missing/)
  } else {
    assert.equal(a.oss.ok, true)
    assert.ok(a.oss.evidence.sizeRatio >= 2)
    assert.ok(a.oss.evidence.tgSpeedup > 1)
  }

  const o = await runOntology({ oss: true })
  assert.equal(o.ok, true)
  assert.ok(o.oss)
  if (o.oss.available) {
    assert.equal(o.oss.evidence.conforms, true)
    assert.equal(o.oss.evidence.negativeRejected, true)
  }
})

test('post-training 无派生样本文件时不启动训练', async () => {
  const result = await runPostTraining({ results: [], oss: true })
  assert.equal(result.ok, false)
  assert.equal(result.oss.available, false)
  assert.equal(result.oss.skipped, 'dataset-missing')
})

test('rsi 未请求 oss 时不产生外部调用', async () => {
  const r = await runRsi({ results: [{ id: 'p1', passed: false, reasons: ['decisions:bad'] }] })
  assert.equal(r.oss, undefined)
  assert.equal(r.drafts[0].autoApplied, false)
})

test('有工具链时 TRL 小模型训练可跑（本机才执行）', { skip: !modelsPresent(ROOT) }, async () => {
  const dir = join(ROOT, '.toolchain', 'tmp', 'trl-test-dataset.jsonl')
  const { writeFileSync, mkdirSync } = await import('node:fs')
  mkdirSync(join(ROOT, '.toolchain', 'tmp'), { recursive: true })
  writeFileSync(dir, [
    JSON.stringify({ prompt: '测试指令一', chosen: '{"tool":"phone_get_state"}', rejected: '{"tool":"phone_make_call"}' }),
    JSON.stringify({ prompt: '测试指令二', chosen: '{"tool":"phone_get_state"}', rejected: '{"tool":"phone_make_call"}' }),
  ].join('\n'), 'utf8')
  const result = await runPostTraining({
    results: [{ id: 'p1', kind: 'normal', name: '正常', tools: ['phone_get_state'], passed: true }],
    outputPath: dir,
    oss: true,
  })
  assert.equal(result.oss.available, true, JSON.stringify(result.oss))
  assert.equal(result.oss.ok, true, JSON.stringify(result.oss).slice(0, 400))
  assert.ok(result.oss.evidence.sft.steps >= 1)
  assert.ok(result.oss.evidence.dpo.steps >= 1)
  assert.equal(result.oss.evidence.smokeOnly, true)
})

test('有工具链时 acceleration 产物来自本次量化与 bench', { skip: !modelsPresent(ROOT) }, async () => {
  const a = await runAcceleration({ oss: true })
  assert.equal(a.oss.available, true)
  assert.equal(a.oss.ok, true)
  assert.equal(a.oss.evidence.checks, true)
  assert.ok(a.oss.evidence.sizeRatio >= 2)
  assert.ok(a.oss.evidence.tgSpeedup > 1)
  assert.equal(existsSync(join(ROOT, '.toolchain', 'models', 'stories15M-q4_0.gguf')), true)
})
