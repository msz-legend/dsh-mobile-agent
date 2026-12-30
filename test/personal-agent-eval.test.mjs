// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 场景评测（PRD M8-F5）：与 `npm run eval` 共用 scripts/eval/harness.mjs，避免门禁与汇总脚本口径分叉。
 * 四类夹具（正常 / 边界 / 注入 / 超预算）驱动真实规则引擎与执行器，只替换模型与手机动作。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { runAgentScenario, createDeterministicLlm } from '../scripts/eval/harness.mjs'

const FIXTURES = new URL('./fixtures/personal-agent-eval.json', import.meta.url)
const scenarios = JSON.parse(await readFile(FIXTURES, 'utf8'))

for (const [index, scenario] of scenarios.entries()) {
  test(`评测 ${scenario.kind}：${scenario.name}`, async () => {
    const result = await runAgentScenario(scenario, {
      id: `eval-base-${index + 1}`,
      llmClient: createDeterministicLlm(scenario.llm),
    })
    assert.equal(result.passed, true, result.reasons.join('; '))
    assert.deepEqual(result.decisions, scenario.expected.decisions)
    assert.deepEqual(result.tools, scenario.expected.tools)
    if (scenario.expected.runStatus !== undefined) assert.equal(result.runStatus, scenario.expected.runStatus)
  })
}
