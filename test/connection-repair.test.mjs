// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import { desiredServiceBinPath, parseServiceBinPath } from '../lib/connection-repair.js'

test('desiredServiceBinPath inserts http2 after tunnel', () => {
  const input = '"C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" tunnel run --token-file C:\\ProgramData\\cloudflared\\token'
  const expected = '"C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" tunnel --protocol http2 run --token-file C:\\ProgramData\\cloudflared\\token'
  assert.equal(desiredServiceBinPath(input), expected)
})

test('desiredServiceBinPath replaces quic and is idempotent', () => {
  const quic = '"C:\\cloudflared.exe" tunnel --protocol quic run --token-file x'
  const http2 = '"C:\\cloudflared.exe" tunnel --protocol http2 run --token-file x'
  assert.equal(desiredServiceBinPath(quic), http2)
  assert.equal(desiredServiceBinPath(http2), http2)
})

test('parseServiceBinPath reads sc qc output', () => {
  const bin = '"C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" tunnel run --token-file C:\\ProgramData\\cloudflared\\token'
  const output = `SERVICE_NAME: cloudflared\n        TYPE                : 10  WIN32_OWN_PROCESS\n        BINARY_PATH_NAME   : ${bin}\n        STATE              : RUNNING\n`
  assert.equal(parseServiceBinPath(output), bin)
  assert.equal(parseServiceBinPath('no bin path here'), '')
})
