// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 演示学习 → Personal Agent 技能表的桥接。
 *
 * 手机演示（DemonstrationRecorder.kt 录制的步骤流）先由 buildFromDemonstration
 * 生成 v2 候选配方，这里把它转换为个人智能体技能表可保存的形态，让"演示学来的
 * 流程"能被规则 action:'skill' 或模型工具引用。
 *
 * 两条硬约束：
 * - 演示里的自由文本（输入的消息、标题等）是用户数据，不烘焙进可复用技能：
 *   含这类文本的演示直接拒绝（skill-requires-variables），个人自动化没有
 *   调用方补变量的机制，静默烘焙更危险。
 * - 技能保存后仍是 candidate，必须经显式 promote 才转 verified：桥接本身
 *   不做任何"已验证"声明，真机回放验证留在用户手上。
 */

import { buildFromDemonstration } from '../demonstration-recorder.js'

// 与 lib/skill-migration.js 的 TEXT_KEYS 同源：这些键的非空字符串值是用户输入，
// 不能进入自动化技能。坐标类数值允许保留（同一配对设备的手势位置）。
const USER_TEXT_KEYS = new Set(['text', 'message', 'title', 'body', 'content'])

const collectUserText = (value, parentKey = '', found = []) => {
  if (Array.isArray(value)) {
    for (const item of value) collectUserText(item, parentKey, found)
    return found
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) collectUserText(item, key, found)
    return found
  }
  if (typeof value === 'string' && USER_TEXT_KEYS.has(parentKey) && value.trim() !== '' && !value.startsWith('$')) {
    found.push(parentKey)
  }
  return found
}

const deriveName = (input, recipe) => {
  const explicit = typeof input.name === 'string' ? input.name.trim() : ''
  if (explicit !== '') return explicit.slice(0, 80)
  const intent = typeof recipe.intent === 'string' ? recipe.intent.trim() : ''
  const base = intent !== '' ? intent : String(recipe.package ?? 'demonstration')
  return base.slice(0, 80)
}

/**
 * 把一段演示事件流转为个人智能体技能表的输入（不落库）。
 * @param {{package?:string, intent?:string, name?:string, events?:Array, pageSignature?:object, fingerprint?:string, pageText?:string}} input
 * @returns {{ok:true, skill:{name:string,description:string,steps:Array,appliesTo:[],pageFingerprint:string|null}}|{ok:false, error:string, variables?:string[]}}
 */
export const skillFromDemonstration = (input = {}) => {
  const built = buildFromDemonstration(input)
  if (built.ok !== true) return { ok: false, error: built.error }
  const recipe = built.recipe
  const variables = []
  for (const step of recipe.steps) {
    collectUserText(step.args ?? {}, '', variables)
  }
  if (variables.length > 0) {
    return { ok: false, error: 'skill-requires-variables', variables: [...new Set(variables)] }
  }
  const fingerprint = typeof recipe.pageSignature?.fingerprint === 'string' && recipe.pageSignature.fingerprint !== ''
    ? recipe.pageSignature.fingerprint.slice(0, 200)
    : null
  return {
    ok: true,
    skill: {
      name: deriveName(input, recipe),
      description: `从手机演示学习：${recipe.package ?? '未知应用'}${recipe.intent ? `（${recipe.intent}）` : ''}`.slice(0, 500),
      steps: recipe.steps,
      appliesTo: [],
      pageFingerprint: fingerprint,
    },
  }
}
