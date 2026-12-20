#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * dsh-mobile-bridge dependency preflight + installer.
 * Run: node scripts/install-deps.mjs [--check-only]
 *
 * Checks every runtime dependency declared in package.json (ws / qrcode / yaml)
 * and offers to install the missing ones with the detected package manager.
 * Optional external helpers (cloudflared / frpc / Tailscale) are reported but
 * never installed silently.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(join(root, 'package.json'))
const checkOnly = process.argv.includes('--check-only')

function version() {
  const v = process.versions.node.split('.').map(Number)
  return v[0] > 22 || (v[0] === 22 && v[1] >= 0)
}

function detect() {
  const m = process.env.npm_config_user_agent || ''
  if (m.startsWith('pnpm')) return 'pnpm'
  if (m.startsWith('yarn')) return 'yarn'
  const pm = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['pnpm'], { encoding: 'utf8' })
  return pm.status === 0 && /pnpm/.test(pm.stdout || '') ? 'pnpm' : 'npm'
}

function installed(name) {
  try {
    const p = require.resolve(`${name}/package.json`, { paths: [root] })
    const { version } = JSON.parse(readFileSync(p, 'utf8'))
    return version
  } catch {
    return null
  }
}

// 依赖清单以 package.json 为准：手写列表曾经漏掉 yaml，源码安装后
// lib/dsl-compiler.js 的 `import { parse } from 'yaml'` 会在运行时才炸。
const deps = Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies || {})
console.log('DSH Mobile Agent - dependency check')
console.log(`  root: ${root}`)
console.log(`  node: ${process.version} ${version() ? 'OK' : '(needs >= 22)'}`)

const missing = []
for (const d of deps) {
  const v = installed(d)
  if (v) console.log(`  [OK] ${d}@${v}`)
  else {
    console.log(`  [MISSING] ${d}`)
    missing.push(d)
  }
}

for (const tool of ['cloudflared', 'frpc', 'tailscale']) {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [tool], { encoding: 'utf8' })
  console.log(`  [${probe.status === 0 ? 'OPTIONAL OK' : 'OPTIONAL'}] ${tool}${probe.status === 0 ? '' : ' (only needed for fixed public address)'}`)
}

if (missing.length === 0) {
  console.log('All runtime dependencies are present.')
  process.exit(0)
}

if (!version()) {
  console.error('Node.js >= 22 is required. Install it from https://nodejs.org/')
  process.exit(1)
}

if (checkOnly) {
  console.error(`Missing dependencies: ${missing.join(', ')}. Run: node scripts/install-deps.mjs`)
  process.exit(1)
}

const pm = detect()
console.log(`Installing missing dependencies with ${pm}: ${missing.join(' ')}`)
const cmd = pm === 'npm' ? 'npm' : pm
const args = pm === 'npm' ? ['install', ...missing] : ['add', ...missing]
const r = spawnSync(cmd, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
if (r.status !== 0) {
  console.error('Dependency installation failed. See the output above.')
  process.exit(r.status || 1)
}
console.log('Dependencies installed. Restart DSH Desktop to load the plugin.')
