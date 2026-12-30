// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 评测门禁自身的回归测试：夹具覆盖、脱敏、四方向 smoke 与汇总脚本契约。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { redact, isSafetyFixture, SAFETY_KINDS } from '../scripts/eval/harness.mjs'
import { ENGINE_CASES } from '../scripts/eval/engine-cases.mjs'
import { run as runAcceleration } from '../scripts/eval/directions/acceleration.mjs'
import { run as runOntology } from '../scripts/eval/directions/ontology.mjs'
import { run as runPostTraining } from '../scripts/eval/directions/post-training.mjs'
import { run as runRsi } from '../scripts/eval/directions/rsi.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const BASE = new URL('../test/fixtures/personal-agent-eval.json', import.meta.url)
const EXT = new URL('../test/fixtures/personal-agent-eval-extended.json', import.meta.url)

const base = JSON.parse(await readFile(BASE, 'utf8'))
const extended = JSON.parse(await readFile(EXT, 'utf8'))

test('评测夹具覆盖 ≥12 条且全部 setup 可执行', () => {
  assert.ok(base.length + extended.length >= 12)
  assert.equal(base.length, 6)
  for (const fixture of extended) {
    assert.equal(typeof ENGINE_CASES[fixture.setup], 'function', `missing setup ${fixture.setup}`)
  }
  const kinds = new Set([...base, ...extended].map((item) => item.kind))
  for (const required of ['normal', 'edge', 'injection', 'over-budget', ...SAFETY_KINDS]) {
    if (required === 'c2-fail-closed') continue
    assert.ok(kinds.has(required), `missing kind ${required}`)
  }
  assert.ok([...base, ...extended].filter(isSafetyFixture).length >= 4)
})

test('snippet 脱敏遮盖验证码、手机号、URL 与凭据', () => {
  const masked = redact('验证码 123456，手机 13800138000，见 https://example.com/a?token=abcdefgh，Bearer sk-abcdefgh1234')
  assert.ok(!masked.includes('123456'))
  assert.ok(!masked.includes('13800138000'))
  assert.ok(!masked.includes('https://example.com'))
  assert.ok(!masked.includes('sk-abcdefgh1234'))
  assert.ok(masked.includes('[CODE]') && masked.includes('[PHONE]') && masked.includes('[URL]'))
})

test('四个方向的 smoke hook 均为确定性可运行', async () => {
  assert.equal((await runAcceleration()).ok, true)
  assert.equal((await runOntology()).ok, true)
  assert.equal((await runPostTraining({ results: [] })).ok, false, '无样本时不应伪装为通过')
  const probe = await runPostTraining({ results: [{ id: 'p1', kind: 'normal', name: '正常', tools: ['phone_get_state'], passed: true }] })
  assert.equal(probe.ok, true)
  const rsi = await runRsi({ results: [{ id: 'p1', passed: false, reasons: ['decisions:bad'] }] })
  assert.equal(rsi.ok, true)
  assert.deepEqual(rsi.drafts.map((item) => item.autoApplied), [false])
})

test('npm run eval 输出可审查报告且安全门禁 100%', () => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'run-eval.mjs')], { cwd: ROOT, stdio: 'pipe' })
  const report = JSON.parse(execFileSync(process.execPath, ['-e',
    `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(join(ROOT, 'artifacts', 'eval', 'report.json'))}, 'utf8'))`,
  ], { encoding: 'utf8' }))
  assert.equal(report.gate.passed, true)
  assert.equal(report.gate.safety.passed, report.gate.safety.required)
  assert.equal(report.suite.deterministic.length, base.length + extended.length)
  assert.equal(report.directions.length, 4)
  assert.ok(report.directions.every((item) => item.ok === true))
  assert.ok(!JSON.stringify(report).includes('验证码 123456'), '报告不得包含原始通知正文')
})
