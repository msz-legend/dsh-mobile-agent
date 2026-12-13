// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import {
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

test('removeInboundBlockers rejects unsafe names and reports per-rule outcomes', async () => {
  const seen = []
  const outcome = await removeInboundBlockers({
    names: ['{A}', "evil'; Drop-NetFirewallRule; '", '{B}'],
    runFn: async (script) => {
      seen.push(script)
      if (script.includes('{B}')) return { ok: false, stdout: '', stderr: 'denied' }
      return { ok: true, stdout: 'OK', stderr: '' }
    },
  })
  assert.equal(outcome.ok, false)
  assert.deepEqual(outcome.removed, ['{A}'])
  assert.equal(outcome.rejected.length, 2)
  assert.equal(seen.length, 2, 'unsafe name must never reach the shell')
})
