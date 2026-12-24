// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 日志脱敏的静态守卫：扫描 lib 下的日志插值，禁止把事件正文或凭据字段写进日志。
 * 运行时已经按隐私级别脱敏，这里防止以后新增日志时回退。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const LIB = fileURLToPath(new URL('../lib/', import.meta.url))

async function jsFiles(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await jsFiles(full)))
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

// 只盯真正敏感的字段：正文、原始报文与凭据。
const FORBIDDEN = /\$\{[^}]*(payload\.(title|text|body)|rawBody|authorization|password|secret|apiKey|api_key)/i

test('lib 下的日志不插值事件正文或凭据字段', async () => {
  const offenders = []
  for (const file of await jsFiles(LIB)) {
    const lines = (await readFile(file, 'utf8')).split('\n')
    lines.forEach((line, index) => {
      if (!/\blog\(/.test(line)) return
      if (FORBIDDEN.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`)
    })
  }
  assert.deepEqual(offenders, [])
})
