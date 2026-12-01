// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import { parseRegEnvValue, TRANSPORT_ENV_NAME, TRANSPORT_ENV_VALUE } from '../lib/connection-repair.js'

test('parseRegEnvValue reads machine env query output', () => {
  const output = `\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\n    ${TRANSPORT_ENV_NAME}    REG_SZ    ${TRANSPORT_ENV_VALUE}\n`
  assert.equal(parseRegEnvValue(output), TRANSPORT_ENV_VALUE)
})

test('parseRegEnvValue returns null when env var is absent', () => {
  const output = '\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\n    Path    REG_EXPAND_SZ    C:\\Windows\n'
  assert.equal(parseRegEnvValue(output), null)
})
