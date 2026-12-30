// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  parseRegEnvValue,
  permissionDenied,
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

// 2026-12-30 事故回归：非管理员 DSH 下 `sc stop` 被拒，服务从未真正重启，
// 旧实现却因「还在 running」返回 true，看门狗推送假成功通知。必须快速失败。
test('restartService fails fast when sc stop is denied', async () => {
  const calls = []
  const runFn = async (bin, args) => {
    calls.push(args.join(' '))
    if (args[0] === 'stop') return { ok: false, stdout: '', stderr: 'Access is denied.', error: 'Access is denied.' }
    return { ok: true, stdout: '', stderr: '' }
  }
  const stateFn = async () => 'running'
  const waitFn = async () => { throw new Error('waitFn must not run after a denied stop') }
  const ok = await restartService({ runFn, stateFn, waitFn })
  assert.equal(ok, false)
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

// C-11b：reg/sc 权限失败码识别（zh/en 常见形态）。
test('permissionDenied recognizes Windows access-denied / elevation markers', () => {
  assert.equal(permissionDenied('ERROR: Access is denied.'), true)
  assert.equal(permissionDenied('系统错误 5。拒绝访问。'), true)
  assert.equal(permissionDenied('The requested operation requires elevation'), true)
  assert.equal(permissionDenied('You must run this as an administrator'), true)
  assert.equal(permissionDenied('以管理员身份运行'), true)
  assert.equal(permissionDenied('cmd.exe exited with code 5'), true)
  assert.equal(permissionDenied('service stopped'), false)
  assert.equal(permissionDenied(''), false)
  assert.equal(permissionDenied(undefined), false)
})

// C-11b：reg add 被拒（非管理员宿主）→ 修复结果带 needsAdmin，前端据此给指引。
test('repair reports needsAdmin when machine env write is access-denied', async () => {
  const deps = {
    serviceState: async () => 'running',
    readMachineEnv: async () => 'quic',
    runFn: async () => ({ ok: false, stdout: '', stderr: 'ERROR: Access is denied.', error: 'reg.exe exited with code 5' }),
  }
  const result = await repairCloudflaredConnection({ publicBase: 'https://tunnel.example', deps })
  assert.equal(result.ok, false)
  assert.match(result.error, /env-write-failed/)
  assert.equal(result.needsAdmin, true)
})

// C-11b：sc stop/start 被拒同样归因为 needsAdmin（重启环内逐次探测）。
test('repair reports needsAdmin when sc start is access-denied during restart', async () => {
  const deps = {
    serviceState: async () => 'running',
    readMachineEnv: async () => TRANSPORT_ENV_VALUE,
    verifyPublic: async () => false,
    runFn: async (bin, args) => (args[0] === 'start' || args[0] === 'stop'
      ? { ok: false, stdout: '', stderr: '系统错误 5。拒绝访问。', error: 'sc.exe exited with code 5' }
      : { ok: true, stdout: '', stderr: '' }),
    stateFn: async () => 'stopped',
    waitFn: async () => false,
  }
  const result = await repairCloudflaredConnection({ publicBase: 'https://tunnel.example', deps })
  assert.equal(result.ok, false)
  assert.equal(result.needsAdmin, true)
})
