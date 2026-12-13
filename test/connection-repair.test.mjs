// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseRegEnvValue,
  repairCloudflaredConnection,
  restartService,
  TRANSPORT_ENV_NAME,
  TRANSPORT_ENV_VALUE,
} from '../lib/connection-repair.js'

test('parseRegEnvValue reads machine env query output', () => {
  const output = `\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\n    ${TRANSPORT_ENV_NAME}    REG_SZ    ${TRANSPORT_ENV_VALUE}\n`
  assert.equal(parseRegEnvValue(output), TRANSPORT_ENV_VALUE)
})

test('parseRegEnvValue returns null when env var is absent', () => {
  const output = '\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\n    Path    REG_EXPAND_SZ    C:\\Windows\n'
  assert.equal(parseRegEnvValue(output), null)
})

// 2026-12-13 事故回归：cloudflared 优雅退出实测 ~29s，旧实现等 stopped 超时后
// 直接返回 false、从不执行 sc start，把健康隧道永久留在停止态。
test('restartService still issues sc start when the stopped wait times out', async () => {
  const calls = []
  let starts = 0
  const runFn = async (bin, args) => {
    calls.push(args.join(' '))
    if (args[0] === 'start') starts += 1
    return { ok: true, stdout: '', stderr: '' }
  }
  const stateFn = async () => (starts >= 2 ? 'running' : 'pending')
  const waitFn = async (target) => target === 'running' && starts >= 2
  const ok = await restartService({ runFn, stateFn, waitFn })
  assert.equal(ok, true)
  assert.equal(calls.filter((c) => c === 'stop cloudflared').length, 1)
  assert.ok(calls.filter((c) => c === 'start cloudflared').length >= 2, `starts: ${calls.join(' | ')}`)
})

test('restartService treats an already-running service as success without sc start', async () => {
  const calls = []
  const runFn = async (bin, args) => {
    calls.push(args.join(' '))
    return { ok: true, stdout: '', stderr: '' }
  }
  const stateFn = async () => 'running'
  const waitFn = async (target) => target === 'running'
  const ok = await restartService({ runFn, stateFn, waitFn })
  assert.equal(ok, true)
  assert.deepEqual(calls, ['stop cloudflared'])
})

test('repair skips restart entirely when tunnel is already healthy (idempotent refresh)', async () => {
  const deps = {
    serviceState: async () => 'running',
    readMachineEnv: async () => TRANSPORT_ENV_VALUE,
    writeMachineEnv: async () => ({ ok: true }),
    restartService: async () => {
      throw new Error('must not restart a healthy tunnel')
    },
    verifyPublic: async () => true,
  }
  const result = await repairCloudflaredConnection({ publicBase: 'https://tunnel.example', deps })
  assert.equal(result.ok, true)
  assert.equal(result.reachable, true)
  assert.equal(result.changed, false)
})

test('repair restarts when env changed even if public entry answers', async () => {
  let restarts = 0
  const deps = {
    serviceState: async () => 'running',
    readMachineEnv: async () => 'quic',
    writeMachineEnv: async () => ({ ok: true }),
    restartService: async () => {
      restarts += 1
      return true
    },
    verifyPublic: async () => true,
  }
  const result = await repairCloudflaredConnection({ publicBase: 'https://tunnel.example', deps })
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(restarts, 1)
})

test('repair rolls back env and restarts again when verification fails after change', async () => {
  const envWrites = []
  let restarts = 0
  const deps = {
    serviceState: async () => 'running',
    readMachineEnv: async () => 'quic',
    writeMachineEnv: async (value) => {
      envWrites.push(value)
      return { ok: true }
    },
    restartService: async () => {
      restarts += 1
      return true
    },
    verifyPublic: async () => false,
  }
  const result = await repairCloudflaredConnection({ publicBase: 'https://tunnel.example', deps })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'public-unreachable')
  assert.equal(result.changed, false)
  assert.deepEqual(envWrites, [TRANSPORT_ENV_VALUE, 'quic'])
  assert.equal(restarts, 2)
})
