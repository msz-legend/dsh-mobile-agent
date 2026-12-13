// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  appRelevant,
  detectInboundBlockers,
  parseBlockers,
  portCovered,
  removeInboundBlockers,
} from '../lib/firewall-guard.js'

test('portCovered matches Any, exact, list and range forms', () => {
  assert.equal(portCovered('Any', 8787), true)
  assert.equal(portCovered('', 8787), true)
  assert.equal(portCovered('8787', 8787), true)
  assert.equal(portCovered('80,443,8787', 8787), true)
  assert.equal(portCovered('1024-9000', 8787), true)
  assert.equal(portCovered('80,443', 8787), false)
  assert.equal(portCovered('8788-9999', 8787), false)
  assert.equal(portCovered('Any', 0), false)
})

test('parseBlockers handles arrays, single objects and garbage', () => {
  const rows = JSON.stringify([
    { name: '{A}', display: 'codex block', desc: 'x', protocol: 'TCP', localport: 'Any' },
    { name: '{B}', display: 'other', desc: 'y', protocol: 'TCP', localport: '53' },
  ])
  const out = parseBlockers(rows, 8787)
  assert.equal(out.length, 1)
  assert.equal(out[0].name, '{A}')
  const single = parseBlockers(JSON.stringify({ name: '{C}', localport: '8787' }), 8787)
  assert.equal(single.length, 1)
  assert.deepEqual(parseBlockers('not json', 8787), [])
  assert.deepEqual(parseBlockers('', 8787), [])
})

test('parseBlockers keeps only rules that can hit the bridge (name-encoded program scope)', () => {
  // 2026-12-14 真机自测发现：用户防火墙弹窗点「阻止」会给 360/WPS 各生成一条
  // localport=Any 的入站阻止规则，若只按端口过滤会误报 8 条并诱导用户删掉无关规则。
  const rows = JSON.stringify([
    { name: 'TCP Query User{A}C:\\users\\x\\appdata\\roaming\\360huabao\\360huabao.exe', display: '360huabao.exe', protocol: 'TCP', localport: 'Any' },
    { name: 'codex-sandbox-inbound-block', display: 'codex block', protocol: 'TCP', localport: 'Any' },
    { name: 'TCP Query User{B}C:\\program files\\nodejs\\node.exe', display: 'node', protocol: 'TCP', localport: 'Any' },
  ])
  const out = parseBlockers(rows, 8787)
  assert.deepEqual(out.map((r) => r.name), ['codex-sandbox-inbound-block', 'TCP Query User{B}C:\\program files\\nodejs\\node.exe'])
})

test('appRelevant: non-user-query rules conservative, user-query path decides', () => {
  assert.equal(appRelevant('codex_sandbox_block_inbound'), true)
  assert.equal(appRelevant(undefined), true)
  assert.equal(appRelevant('TCP Query User{G}C:\\Program Files\\nodejs\\node.exe'), true)
  assert.equal(appRelevant('UDP Query User{G}C:\\Program Files\\cloudflared\\cloudflared.exe'), true)
  assert.equal(appRelevant('TCP Query User{G}C:\\users\\x\\appdata\\roaming\\360safe\\softmgr\\sesvcr.exe'), false)
  assert.equal(appRelevant('TCP Query User{G}D:\\wps office\\12.1.0.24657\\office6\\wpscloudsvr.exe'), false)
})

test('detectInboundBlockers surfaces blockers and never throws on failure', async () => {
  const ok = await detectInboundBlockers({
    edgePort: 8787,
    runFn: async () => ({ ok: true, stdout: JSON.stringify([{ name: '{A}', localport: 'Any', protocol: 'TCP' }]) }),
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.blockers.length, 1)
  const bad = await detectInboundBlockers({
    edgePort: 8787,
    runFn: async () => ({ ok: false, stdout: '', stderr: 'boom' }),
  })
  assert.equal(bad.ok, false)
  assert.match(bad.error, /boom/)
})

test('removeInboundBlockers neutralizes injection and reports per-rule outcomes', async () => {
  const seen = []
  const outcome = await removeInboundBlockers({
    names: ['{A}', "evil'; Drop-NetFirewallRule; '", "line\nbreak", '{B}'],
    runFn: async (script) => {
      seen.push(script)
      if (script.includes("'{A}'")) return { ok: true, stdout: 'OK', stderr: '' }
      return { ok: false, stdout: '', stderr: 'no such rule / denied' }
    },
  })
  assert.equal(outcome.ok, false)
  // 引号翻倍后进单引号字面量，注入变成普通字符串（规则不存在 → Remove 失败 → rejected）
  assert.ok(seen.some((s) => s.includes(`'evil''; Drop-NetFirewallRule; '''`)), seen.join(' | '))
  assert.ok(!seen.some((s) => s.includes('line\nbreak')), 'control chars must never reach the shell')
  assert.deepEqual(outcome.removed, ['{A}'])
  assert.equal(outcome.rejected.length, 3)
})
