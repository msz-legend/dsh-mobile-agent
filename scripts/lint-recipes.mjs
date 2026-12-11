#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// lint-recipes.mjs — 静态检查统一 HOST store 的 recipes.json 与 skills.json。
// 用法：
//   node scripts/lint-recipes.mjs [--json]
// 退出码：errors>0 → 1；仅 warnings → 0。
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { openHostStores } from '../lib/host-store.js'
import { lintStores } from '../lib/recipe-lint.js'

function parseArgs(argv) {
  const args = {}
  for (const key of argv) {
    if (key === '--json') args.json = true
    else if (key === '--help') args.help = true
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const { dir } = await openHostStores()
  const parseRecipes = (text) => {
    const parsed = JSON.parse(text)
    // app-memory store 落盘为裸数组；兼容 {recipes:[...]} 包裹形态。
    return Array.isArray(parsed) ? parsed : parsed.recipes ?? []
  }
  const [recipesRaw, skillsRaw] = await Promise.all([
    readFile(path.join(dir, 'recipes.json'), 'utf8').catch(() => null),
    readFile(path.join(dir, 'skills.json'), 'utf8').catch(() => null),
  ])
  const recipes = recipesRaw !== null ? parseRecipes(recipesRaw) : []
  const skills = skillsRaw !== null ? JSON.parse(skillsRaw).skills ?? [] : []
  const { errors, warnings } = lintStores({ recipes, skills })

  if (args.json) {
    console.log(JSON.stringify({ dir, counts: { recipes: recipes.length, skills: skills.length, errors: errors.length, warnings: warnings.length }, errors, warnings }, null, 2))
  } else {
    console.log(`host store: ${dir}`)
    console.log(`recipes: ${recipes.length}, skills: ${skills.length}`)
    for (const issue of errors) console.log(`  ERROR   ${issue.file} ${issue.id} ${issue.field}: ${issue.message}`)
    for (const issue of warnings) console.log(`  WARNING ${issue.file} ${issue.id} ${issue.field}: ${issue.message}`)
    console.log(`total: ${errors.length} error(s), ${warnings.length} warning(s)`)
  }
  process.exit(errors.length > 0 ? 1 : 0)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
