#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// run-workflow.mjs — 编译并执行 YAML 工作流（决策③）。
// 用法：
//   node scripts/run-workflow.mjs --file workflows/<name>.yml [--var k=v ...] [--dry-run]
//        [--gateway http://127.0.0.1:8787]
// 编译期在进程内读统一 HOST store 的最新 skills（决策⑥）；运行期经
// POST /phone-control/invoke {action:'run_plan'} 走网关既有链路（loopback-only）。
import { readFile } from 'node:fs/promises'
import { openHostStores } from '../lib/host-store.js'
import { compileWorkflowText } from '../lib/dsl-compiler.js'

function parseArgs(argv) {
  const args = { vars: {} }
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]
    if (!key.startsWith('--')) continue
    const name = key.slice(2)
    if (name === 'help') args.help = true
    else if (name === 'var') {
      const raw = argv[++i] ?? ''
      const eq = raw.indexOf('=')
      if (eq <= 0) {
        console.error(`--var expects key=value, got: ${raw}`)
        process.exit(1)
      }
      const k = raw.slice(0, eq)
      const v = raw.slice(eq + 1)
      args.vars[k] = v !== '' && !Number.isNaN(Number(v)) && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
    } else if (name === 'dry-run') args.dryRun = true
    else args[name] = argv[++i]
  }
  return args
}

function usage() {
  console.log(`Usage:
  node scripts/run-workflow.mjs --file workflows/<name>.yml [--var key=value ...] [--dry-run] [--gateway http://127.0.0.1:8787]

Compile a YAML workflow against the unified HOST skill store and dispatch the
resulting plan through the gateway's /phone-control/invoke (loopback only).
--dry-run compiles and prints the plan without touching the device.`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.file) {
    usage()
    process.exit(args.help ? 0 : 1)
  }
  const { skillStore, dir } = await openHostStores()
  const skills = await skillStore.listAll()
  const text = await readFile(args.file, 'utf8')
  const compiled = compileWorkflowText(text, { skills, vars: args.vars })
  if (!compiled.ok) {
    console.error('compile FAILED:')
    for (const error of compiled.errors) console.error(`  ${error.step ?? '(doc)'}: ${error.message}`)
    process.exit(1)
  }
  for (const warning of compiled.warnings) console.warn(`  WARNING ${warning.step}: ${warning.message}`)
  console.log(`compiled: ${compiled.plan.steps.length} step(s) (store: ${dir})`)
  if (args.dryRun) {
    console.log(JSON.stringify(compiled.plan, null, 2))
    return
  }

  // 插件路由挂在 DSH host webServer 的 /plugins/dsh-mobile-bridge 下（loopback 可达）。
  // 注意：8787 是 edge 反代，要求配对 cookie，CLI 不走它。
  const base = (args.gateway ?? process.env.DSH_HOST_URL ?? 'http://127.0.0.1:58700').replace(/\/+$/, '')
  const endpoint = `${base}/plugins/dsh-mobile-bridge/phone-control/invoke`
  // sessionId 决定审批归属：默认取当前 harness 会话（DSH_SESSION_ID），使本 CLI
  // 的 plan 审批与宿主 phone 工具调用同一份会话上下文（routes.js 注释约定）。
  const sessionId = args['session-id'] ?? process.env.DSH_SESSION_ID ?? 'workflow-cli'
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'run_plan', payload: { plan: compiled.plan }, sessionId }),
    signal: AbortSignal.timeout(180_000),
  })
  const body = await response.text()
  if (!response.ok) {
    console.error(`gateway ${response.status}: ${body}`)
    process.exit(1)
  }
  let result
  try {
    result = JSON.parse(body)
  } catch {
    console.log(body)
    return
  }
  console.log(JSON.stringify(result, null, 2))
  if (result && result.ok === false) process.exit(1)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
