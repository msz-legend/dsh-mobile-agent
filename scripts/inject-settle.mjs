#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// inject-settle.mjs — 在 recipe/skill 的指定步之后插入 wait_ui settle 步（决策⑤）。
// 用法：
//   node scripts/inject-settle.mjs --kind recipe|skill --id <id> --after-index <n>
//        --selector-by resourceId|text|description --selector-value <v> [--timeout-ms 5000]
// 纯核心在 lib/settle-inject.js；此处负责读写 store 与重算 skill hash。
import { openHostStores } from '../lib/host-store.js'
import { injectSettleStep } from '../lib/settle-inject.js'
import { repinRecipeFingerprint, repinSkillFingerprint } from '../lib/fingerprint-repin.js'

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    if (name === 'help') args.help = true
    else args[name] = argv[++i]
  }
  return args
}

function usage() {
  console.log(`Usage:
  node scripts/inject-settle.mjs --kind recipe|skill --id <id> --after-index <n>
      --selector-by resourceId|text|description --selector-value <v> [--timeout-ms 5000]

Inserts a wait_ui settle step after steps[afterIndex] (0-based) so gestures are
not swallowed by an opening panel/animation (see docs/lessons: clock FAB case).
For skills the contentHash is recomputed via repinSkillFingerprint.`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const afterIndex = Number(args['after-index'])
  const timeoutMs = args['timeout-ms'] !== undefined ? Number(args['timeout-ms']) : undefined
  if (args.help || !args.kind || !args.id || !Number.isInteger(afterIndex) || !args['selector-by'] || !args['selector-value']) {
    usage()
    process.exit(args.help ? 0 : 1)
  }
  if (args.kind !== 'recipe' && args.kind !== 'skill') {
    console.error(`--kind must be "recipe" or "skill", got: ${args.kind}`)
    process.exit(1)
  }
  const { appMemory, skillStore, dir } = await openHostStores()
  console.log(`host store: ${dir}`)

  if (args.kind === 'recipe') {
    const recipes = await appMemory.listAll()
    const recipe = recipes.find((entry) => entry && entry.id === args.id)
    if (recipe === undefined) {
      console.error(`recipe not found: ${args.id}`)
      process.exit(1)
    }
    const result = injectSettleStep(recipe.steps, {
      afterIndex,
      selector: { by: args['selector-by'], value: args['selector-value'] },
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
    if (!result.ok) {
      console.error(`inject failed: ${result.error}`)
      process.exit(1)
    }
    const updated = repinRecipeFingerprint(recipe, recipe.pageSignature?.fingerprint ?? '')
    if (updated === null) {
      console.error('failed to build updated recipe (fingerprint missing?)')
      process.exit(1)
    }
    updated.steps = result.steps
    await appMemory.save(updated)
    console.log(`recipe ${args.id}: wait_ui inserted at steps[${result.insertedAt}] (now ${result.steps.length} steps)`)
    return
  }

  const skill = await skillStore.get(args.id)
  if (skill === null) {
    console.error(`skill not found: ${args.id}`)
    process.exit(1)
  }
  const result = injectSettleStep(skill.plan.steps, {
    afterIndex,
    selector: { by: args['selector-by'], value: args['selector-value'] },
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  })
  if (!result.ok) {
    console.error(`inject failed: ${result.error}`)
    process.exit(1)
  }
  const patched = { ...skill, plan: { ...skill.plan, steps: result.steps, max_steps: result.steps.length } }
  const saved = repinSkillFingerprint(patched, skill.pageSignature?.fingerprint ?? '')
  if (!saved.ok) {
    console.error(`inject failed: ${saved.error}`)
    process.exit(1)
  }
  await skillStore.save(saved.skill)
  console.log(`skill ${args.id}: wait_ui inserted at plan.steps[${result.insertedAt}] (now ${result.steps.length} steps), contentHash -> ${saved.skill.contentHash}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
