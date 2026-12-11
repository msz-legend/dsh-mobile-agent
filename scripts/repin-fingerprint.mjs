#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// repin-fingerprint.mjs — 指纹 mismatch 后把 recipe/skill 重 pin 到设备实测指纹。
// 用法：
//   node scripts/repin-fingerprint.mjs --kind recipe|skill --id <id> --fingerprint fp-xxxx [--note "..."]
// 读统一 HOST store（剥掉 harness 注入的 DSH_PROFILE_DIR），带备份地原子写回。
import { openHostStores } from '../lib/host-store.js'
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
  node scripts/repin-fingerprint.mjs --kind recipe|skill --id <id> --fingerprint <fp-...> [--note "..."]

Reads the unified HOST store (~/.dsh/dsh-mobile-bridge/app-memory/), rewrites the
pageSignature.fingerprint of the target, recomputes contentHash (skills), and
saves atomically with a .bak backup written next to the store file first.`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.kind || !args.id || !args.fingerprint) {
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
    const updated = repinRecipeFingerprint(recipe, args.fingerprint)
    if (updated === null) {
      console.error('repin failed: invalid recipe or fingerprint')
      process.exit(1)
    }
    await appMemory.save(updated)
    console.log(`recipe ${args.id}: fingerprint -> ${updated.pageSignature.fingerprint} (updatedAt ${new Date(updated.updatedAt).toISOString()})`)
    return
  }

  const skill = await skillStore.get(args.id)
  if (skill === null) {
    console.error(`skill not found: ${args.id}`)
    process.exit(1)
  }
  const result = repinSkillFingerprint(skill, args.fingerprint)
  if (!result.ok) {
    console.error(`repin failed: ${result.error}`)
    process.exit(1)
  }
  await skillStore.save(result.skill)
  console.log(`skill ${args.id}: fingerprint -> ${result.skill.pageSignature.fingerprint}, contentHash -> ${result.skill.contentHash}, status ${result.skill.status}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
