import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const skillDir = fileURLToPath(new URL('../docs/skills/dev-agent-orchestration/', import.meta.url))
const read = (relative) => readFile(path.join(skillDir, relative), 'utf8')

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  assert.ok(match, 'SKILL.md must start with YAML frontmatter')
  const fields = {}
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (pair) fields[pair[1]] = pair[2].replace(/^"|"$/g, '')
  }
  return fields
}

test('dev-agent-orchestration SKILL.md is a model-invoked skill with a matching name', async () => {
  const skill = await read('SKILL.md')
  const meta = frontmatter(skill)
  assert.equal(meta.name, 'dev-agent-orchestration')
  assert.equal(meta.display_name, 'Dev Agent Orchestration')
  assert.ok(meta.description.length >= 40, 'description must describe trigger branches')
  for (const trigger of ['Agent 选型', '模型配对', '最小 Agent 组合', '点击']) {
    assert.ok(meta.description.includes(trigger), `description must carry trigger: ${trigger}`)
  }
  assert.ok(!skill.includes('disable-model-invocation'), 'skill must stay model-invoked')
})

test('SKILL.md defines all five stages, handoffs, gates and completion criteria', async () => {
  const skill = await read('SKILL.md')
  const stages = [
    ['① 需求方案理解', 'pi', 'REQ.md'],
    ['② 技术方案输出', 'Claude Code', 'DESIGN.md'],
    ['③ 代码开发', 'Codex', 'PR'],
    ['④ 自测', 'Hermes', 'QA_REPORT.md'],
    ['⑤ 点击等功能性测试', 'DeepSeek Harness', 'FUNC_TEST_REPORT.md'],
  ]
  for (const [stage, agent, artifact] of stages) {
    assert.ok(skill.includes(stage), `missing stage ${stage}`)
    assert.ok(skill.includes(agent), `missing agent ${agent} for ${stage}`)
    assert.ok(skill.includes(artifact), `missing handoff ${artifact} for ${stage}`)
  }
  assert.ok((skill.match(/Completion criterion:/g) ?? []).length >= 5)
  assert.ok(skill.includes('缺陷回流') && skill.includes('不同模型'), 'must state isolation and feedback loop')
  assert.ok(skill.includes('Codex（覆盖①②③）+ Hermes（④）+ DSH（⑤）'), 'must state the minimal trio')
})

test('stage-assignment.md carries the full eight-column table for every stage', async () => {
  const table = await read('references/stage-assignment.md')
  const header = table.split(/\r?\n/).find((line) => line.startsWith('| 阶段 |'))
  assert.ok(header, 'eight-column table header is missing')
  const columns = header.split('|').slice(1, -1).map((cell) => cell.trim())
  assert.deepEqual(columns, [
    '阶段', 'Agent 角色', '具体分工', '输入输出与交接物',
    '推荐配对模型（具体名称）', '选择与配对理由', '成本/效果权衡', '验收标准',
  ])
  for (const stage of ['① 需求方案理解', '② 技术方案输出', '③ 代码开发', '④ 自测', '⑤ 点击等功能性测试', '编排协调']) {
    assert.ok(table.includes(`**${stage}**`) || table.includes(stage), `table row missing: ${stage}`)
  }
  for (const model of ['dumate/qwen38-flash', 'zcode/GLM-5.3', 'zcode/GLM-5.3-Flash', 'autoclaw/zai_glm-5.3-flash', 'claude-sonnet-5-5', 'gemini-3.8-flash']) {
    assert.ok(table.includes(model), `table must pair model ${model}`)
  }
  assert.ok(table.includes('A1 交付 Agent = Codex') && table.includes('A2 质量 Agent = Hermes') && table.includes('A3 功能测试 Agent = DSH'))
})

test('model-pairs.md covers measured local providers and both cost tiers without secrets', async () => {
  const models = await read('references/model-pairs.md')
  for (const provider of ['zcode', 'autoclaw', 'dumate', 'workbuddy', 'trae-cn', 'opencode-zen-free']) {
    assert.ok(models.includes(provider), `missing configured provider ${provider}`)
  }
  for (const model of ['GLM-5.3-Flash', 'deepseek-v4-pro', 'qwen38-flash', 'qwen2.5-vl-32b-instruct', 'gpt-6-luna', 'claude-haiku-5-5', 'gemini-3.8-flash']) {
    assert.ok(models.includes(model), `missing model ${model}`)
  }
  for (const assumption of ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']) {
    assert.ok(models.includes(assumption), `missing assumption ${assumption}`)
  }
  assert.ok(models.includes('USD') && models.includes('元 / 1M'), 'must cover international and domestic price tiers')
  assert.ok(models.includes('不含任何 API key / token'))
})

test('click-testing.md implements whitelist, evidence loop, P0-P3, report template and phone branch', async () => {
  const click = await read('references/click-testing.md')
  for (const tool of ['browser_snapshot', 'browser_take_screenshot', 'browser_click', 'browser_type/fill', 'browser_console_messages']) {
    assert.ok(click.includes(tool), `whitelist tool missing: ${tool}`)
  }
  assert.ok(click.includes('排除') && click.includes('run-code'))
  for (const principle of ['纯黑盒', '忠于实际页面', '测试与修复分离', '交叉验证']) {
    assert.ok(click.includes(principle), `principle missing: ${principle}`)
  }
  for (const priority of ['P0 主流程', 'P1 交互反馈', 'P2 输入边界', 'P3 布局样式']) {
    assert.ok(click.includes(priority), `priority missing: ${priority}`)
  }
  assert.ok(click.includes('BUG-00X') && click.includes('Actual (visual)') && click.includes('Console:'))
  assert.ok(click.includes('phone_control') && click.includes('phone-workflow-learning') && click.includes('C2/C3'))
  assert.ok(click.includes('Playwright Test') && click.includes('trace.zip'))
})

test('disclosed references resolve and agent interface files agree with the skill', async () => {
  const skill = await read('SKILL.md')
  const refs = [...new Set([
    ...[...skill.matchAll(/references\/[A-Za-z0-9._/-]+\.md/g)].map((m) => m[0]),
    ...[...skill.matchAll(/agents\/[A-Za-z0-9._/-]+\.yaml/g)].map((m) => m[0]),
  ])]
  assert.ok(refs.length >= 3, 'SKILL.md must disclose its reference files')
  for (const ref of refs) {
    await read(ref)
  }
  for (const agent of ['doubao', 'openai']) {
    const yaml = await read(`agents/${agent}.yaml`)
    const meta = frontmatter(skill)
    assert.ok(yaml.includes(`display_name: "${meta.display_name}"`))
    assert.ok(yaml.includes('default_prompt: "Use $dev-agent-orchestration'))
    assert.ok(yaml.includes('allow_implicit_invocation: true'))
  }
})

test('no credentials are embedded anywhere in the skill', async () => {
  const files = ['SKILL.md', 'references/stage-assignment.md', 'references/model-pairs.md', 'references/click-testing.md', 'agents/doubao.yaml', 'agents/openai.yaml']
  const secretPatterns = [
    /(?:sk-|sk-ant-)[A-Za-z0-9_-]{16,}/,
    /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
    /(?:api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*["'][^"'\s]{8,}/i,
    /-----BEGIN [A-Z ]*PRIVATE KEY/,
  ]
  for (const file of files) {
    const text = await read(file)
    for (const pattern of secretPatterns) {
      assert.ok(!pattern.test(text), `possible credential in ${file}: ${pattern}`)
    }
  }
})
