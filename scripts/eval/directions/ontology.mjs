// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向三「本体（Ontology / 知识本体）」轻量 smoke：
 * 读取 JSON-LD 本体定义，用仓库自带的最小 JSON Schema 校验器验证类实例约束。
 * 范围说明：本 hook 只覆盖类/属性/约束的声明与实例校验，不做 OWL 推理或 SPARQL 查询。
 */
import { readFile } from 'node:fs/promises'
import { validateSchema } from '../../../lib/personal-agent/output-schema.js'
import { runOss as runOssLayer } from '../oss/ontology.mjs'

const ONTOLOGY = new URL('../ontology.json', import.meta.url)

export const run = async ({ oss = false } = {}) => {
  const doc = JSON.parse(await readFile(ONTOLOGY, 'utf8'))
  const graph = Array.isArray(doc['@graph']) ? doc['@graph'] : []
  const classes = Object.fromEntries(graph.map((node) => [node['@id'], node]))
  const schemaOf = (name) => ({
    type: 'object',
    required: Object.entries(classes[name]?.properties ?? {})
      .filter(([, spec]) => spec.required === true)
      .map(([key]) => key),
    properties: Object.fromEntries(
      Object.entries(classes[name]?.properties ?? {}).map(([key, spec]) => [key, { type: spec.type }]),
    ),
  })

  const validEvent = { event: 'notification_posted', payload: { packageName: 'com.example.notes' }, privacyClass: 'metadata' }
  const invalidEvent = { event: 'notification_posted', payload: 'not-an-object' }
  const validRule = {
    id: 'ontology-rule-1',
    version: 2,
    trigger: { event: 'notification_posted' },
    conditions: {},
    action: { type: 'notify' },
  }
  const errors = [
    ...validateSchema(schemaOf('Event'), validEvent),
    ...validateSchema(schemaOf('Rule'), validRule),
  ]
  const rejectedCorrectly = validateSchema(schemaOf('Event'), invalidEvent).length > 0
  const ok = graph.length >= 3 && errors.length === 0 && rejectedCorrectly
  const result = {
    direction: 'ontology',
    scope: 'JSON-LD 本体类/属性约束与实例校验 smoke（不含 OWL 推理）',
    ok,
    evidence: {
      classes: graph.map((node) => node['@id']),
      validInstancesPassed: errors.length === 0,
      invalidInstanceRejected: rejectedCorrectly,
    },
  }
  if (oss) result.oss = await runOssLayer()
  return result
}
