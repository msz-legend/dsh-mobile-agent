// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向三「本体（Ontology）」的真实开源接入：LinkML → SHACL → pySHACL + rdflib。
 *
 * 1) LinkML 模型：scripts/eval/oss/schema/personal-agent.yaml（schema 唯一来源）
 * 2) `gen-shacl --closed` 已生成 scripts/eval/oss/schema/personal-agent.shacl.ttl（入库，可 diff 审查）
 * 3) 本 hook 用仓库真实模块归一化实例（normalizeDeviceEvent / validateRule / validateSkill），
 *    交给 pySHACL 校验 SHACL 约束，并用 SPARQL 统计实例数。
 *
 * 范围：这一层验证的是「数据契约」——必填、类型、枚举、闭世界；不包含 OWL 推理机
 *      （推理交给 SHACL 的 rdfs 预推理，不是 Hermit/ELK）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execSync } from 'node:child_process'
import { normalizeDeviceEvent } from '../../../lib/personal-agent/event-envelope.js'
import { validateSkill } from '../../../lib/skill-store.js'
import { validateRule } from '../../../lib/personal-agent/rules-store.js'
import { ROOT, runPythonIntegration } from './toolchain.mjs'

const schemaYaml = join(ROOT, 'scripts', 'eval', 'oss', 'schema', 'personal-agent.yaml')
const shapesTtl = join(ROOT, 'scripts', 'eval', 'oss', 'schema', 'personal-agent.shacl.ttl')

/** 用真实模块把夹具归一化为受约束的实例。 */
export const buildInstances = () => {
  const fixtures = JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', 'personal-agent-eval.json'), 'utf8'))
  const envelopes = fixtures
    .map((fixture) => normalizeDeviceEvent(fixture.event, { now: 1735689600000, sourceId: 'eval' }))
    .filter(Boolean)
  const events = envelopes.map((env) => ({
    eventType: env.event,
    privacyClass: env.privacyClass,
    payloadJson: JSON.stringify(env.payload),
    eventTitle: env.event,
  }))

  const rules = []
  for (const fixture of fixtures) {
    const checked = validateRule({
      id: `eval-${fixture.kind}`,
      name: fixture.name,
      trigger: { event: 'notification_posted', packageName: 'com.coloros.alarmclock' },
      conditions: { hasContent: true },
      action: { type: 'notify' },
      mode: 'shadow',
    })
    if (checked.ok) {
      rules.push({
        ruleId: checked.rule.id,
        ruleVersion: checked.rule.version ?? 1,
        ruleMode: checked.rule.mode ?? 'shadow',
        triggerJson: JSON.stringify(checked.rule.trigger ?? {}),
        actionJson: JSON.stringify(checked.rule.action ?? {}),
      })
    }
  }

  const rawSkill = {
    id: 'eval-skill',
    version: 1,
    description: 'ontology instance from skill-store validator',
    package: 'com.example.app',
    pageSignature: { fingerprint: 'fp-eval-1' },
    preconditions: [],
    variables: [],
    plan: { intent: 'tap save', on_failure: 'stop_and_report', max_steps: 1, steps: [{ cap: 'tap', args: { x: 1, y: 1 } }] },
    status: 'verified',
  }
  const skillChecked = validateSkill(rawSkill)
  const skills = skillChecked.ok
    ? [{
      skillId: skillChecked.skill.id,
      skillStatus: skillChecked.skill.status,
      packageName: skillChecked.skill.package,
      pageFingerprint: skillChecked.skill.pageSignature.fingerprint,
    }]
    : []

  const runs = [{
    runId: 'eval-run-1',
    runStatus: 'succeeded',
    runPassed: true,
  }]

  return { EventEnvelope: events, Rule: rules, Skill: skills, RunRecord: runs }
}

export const runOss = async () => {
  if (!readFileSync(shapesTtl, 'utf8').includes('sh:NodeShape')) {
    return { available: false, ok: false, tool: 'LinkML + pySHACL + rdflib', skipped: 'shacl-shapes-missing' }
  }
  const instances = buildInstances()
  const total = Object.values(instances).reduce((sum, rows) => sum + rows.length, 0)
  const result = runPythonIntegration('ontology_check.py', { instances, expectedInstances: total })
  if (!result.available) {
    return { available: false, ok: false, tool: 'LinkML + pySHACL + rdflib', skipped: result.error }
  }
  if (!result.data) {
    return { available: true, ok: false, tool: 'LinkML + pySHACL + rdflib', error: result.error }
  }
  const d = result.data
  return {
    available: true,
    ok: d.ok === true,
    tool: 'LinkML + pySHACL + rdflib',
    version: `pyshacl ${d.tools?.pyshacl ?? '?'} / rdflib ${d.tools?.rdflib ?? '?'}`,
    evidence: {
      schema: 'scripts/eval/oss/schema/personal-agent.yaml',
      shapes: 'scripts/eval/oss/schema/personal-agent.shacl.ttl',
      shaclTriples: d.shaclTriples,
      graphTriples: d.graphTriples,
      conforms: d.conforms,
      // 4 个负对照逐例结果（true = 该坏数据被 SHACL 拒绝）；negativeRejected 保留为全部通过时的布尔（向后兼容）。
      negativesByCase: d.negatives,
      negativesSkipped: d.negativesSkipped,
      // 每个负例实际触发的 SHACL 约束组件（如 MinCountConstraintComponent / InConstraintComponent /
      // DatatypeConstraintComponent / ClosedConstraintComponent），作为拒绝原因的证据。
      negativeDetails: d.negativeDetails,
      negativeRejected: d.negativeRejected,
      instancesByClass: d.instancesByClass,
      shadowRuleInstances: d.shadowRuleInstances,
      report: d.report || undefined,
      generator: 'linkml gen-shacl --closed',
    },
  }
}

/** 仅用于本机刷新生成物，不作为 gate。 */
export const generateShapes = () => {
  execSync('gen-shacl --closed scripts/eval/oss/schema/personal-agent.yaml > scripts/eval/oss/schema/personal-agent.shacl.ttl', {
    cwd: ROOT,
    shell: true,
  })
}

export const run = async () => runOss()
export { schemaYaml, shapesTtl }
