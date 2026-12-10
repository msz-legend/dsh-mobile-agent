// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/daemon-watchdog.js 行为测试（全 fake 注入，不碰真网络）：
 *   a. 探活成功：不重启、不生成 token、stop() 为安全 no-op；
 *   b. 探活失败 → 重启成功：透传参数、内部生成 64 位小写 hex token、持有 handle；
 *   c. 重启后仍失败：alive:false，error 为首次错误消息；
 *   d. 单飞：并发 ensureAlive 只触发一次 ensureFn；
 *   e. 外部指定 token：重启时原样复用；
 *   f. 轮询：周期 ensureAlive 直到 alive，stopPolling 后不再调用；
 *   g. stop()：持有 handle 时清理之；未持有时不动任何东西。
 */
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'

import { createDaemonSupervisor } from '../lib/daemon-watchdog.js'
import { DaemonError } from '../lib/shell-daemon.js'

/**
 * 造一个按脚本应答的 fake rpcFn：条目为 Error 则抛出，否则作为结果返回；
 * 耗尽后重复最后一项（模拟稳定状态）。calls 记录每次调用的入参。
 */
function makeRpc(script) {
  const calls = []
  const queue = [...script]
  const rpcFn = async (port, method, params, options = {}) => {
    calls.push({ port, method, params, options })
    const next = queue.length > 1 ? queue.shift() : queue[0]
    if (next instanceof Error) throw next
    return next
  }
  return { rpcFn, calls }
}

/** 造一个记录入参并返回 fake handle（自带 stop 计数）的 ensureFn。 */
function makeEnsure(calls) {
  let stopCount = 0
  const ensureFn = async (args) => {
    calls.push(args)
    return {
      port: args.port,
      proto: 1,
      jarPath: 'fake.jar',
      stop: async () => {
        stopCount += 1
      },
    }
  }
  ensureFn.stopCount = () => stopCount
  return ensureFn
}

test('a) 探活成功：不重启，token 保持 null，stop() 安全 no-op', async () => {
  const { rpcFn, calls } = makeRpc([{ proto: 1 }])
  const ensureFn = async () => {
    throw new Error('ensureFn must not be called')
  }
  const supervisor = createDaemonSupervisor({ port: 43110, rpcFn, ensureFn })
  assert.equal(supervisor.alive, null)
  assert.equal(supervisor.token, null)
  const result = await supervisor.ensureAlive()
  assert.deepEqual(result, { alive: true, restarted: false, proto: 1 })
  assert.equal(supervisor.alive, true)
  assert.equal(supervisor.token, null)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].port, 43110)
  assert.equal(calls[0].method, 'ping')
  assert.equal(calls[0].params, undefined)
  assert.equal(calls[0].options.timeoutMs, 3000)
  await assert.doesNotReject(supervisor.stop())
})

test('b) 探活失败 → 重启成功：透传参数并固定内部生成的 token', async () => {
  const { rpcFn, calls } = makeRpc([new DaemonError('connect', 'refused'), { proto: 1 }])
  const ensureCalls = []
  const ensureFn = makeEnsure(ensureCalls)
  const supervisor = createDaemonSupervisor({
    serial: 'FAKE123',
    adb: 'adb',
    androidDir: '/tmp/android',
    port: 43110,
    jarPath: 'fake.jar',
    rpcFn,
    ensureFn,
  })
  const result = await supervisor.ensureAlive()
  assert.equal(result.alive, true)
  assert.equal(result.restarted, true)
  assert.equal(result.proto, 1)
  assert.equal(result.error, 'refused')
  assert.equal(supervisor.alive, true)
  const token = supervisor.token
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.equal(ensureCalls.length, 1)
  const args = ensureCalls[0]
  assert.equal(args.serial, 'FAKE123')
  assert.equal(args.adb, 'adb')
  assert.equal(args.androidDir, '/tmp/android')
  assert.equal(args.port, 43110)
  assert.equal(args.jarPath, 'fake.jar')
  assert.equal(args.build, false)
  assert.equal(args.token, token)
  assert.equal(args.rpcFn, rpcFn)
  assert.equal(typeof args.logger, 'function')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].method, 'ping')
  assert.equal(calls[0].options.token, null)
  assert.equal(calls[1].method, 'ping')
  assert.equal(calls[1].options.token, token)
  await supervisor.stop()
  assert.equal(ensureFn.stopCount(), 1)
})

test('c) 重启后仍失败：alive:false，error 为首次错误消息', async () => {
  const { rpcFn } = makeRpc([
    new DaemonError('connect', 'refused'),
    new DaemonError('timeout', 'still dead'),
  ])
  const ensureCalls = []
  const supervisor = createDaemonSupervisor({ port: 43110, rpcFn, ensureFn: makeEnsure(ensureCalls) })
  const result = await supervisor.ensureAlive()
  assert.equal(result.alive, false)
  assert.equal(result.restarted, true)
  assert.equal(result.proto, null)
  assert.equal(result.error, 'refused')
  assert.equal(supervisor.alive, false)
  assert.match(supervisor.token, /^[0-9a-f]{64}$/)
  assert.equal(ensureCalls.length, 1)
})

test('d) 单飞：并发 ensureAlive 共享一次恢复，ensureFn 只调一次', async () => {
  const { rpcFn, calls } = makeRpc([new DaemonError('connect', 'down'), { proto: 2 }])
  const ensureCalls = []
  const ensureFn = async (args) => {
    ensureCalls.push(args)
    await sleep(25)
    return { port: args.port, proto: 2, stop: async () => {} }
  }
  const supervisor = createDaemonSupervisor({ port: 43110, rpcFn, ensureFn })
  const results = await Promise.all([supervisor.ensureAlive(), supervisor.ensureAlive()])
  for (const r of results) {
    assert.equal(r.alive, true)
    assert.equal(r.restarted, true)
    assert.equal(r.proto, 2)
  }
  assert.equal(ensureCalls.length, 1)
  assert.equal(calls.length, 2)
  await supervisor.stop()
})

test('e) 固定 token 复用：重启时 ensureFn 收到同一 token', async () => {
  const { rpcFn, calls } = makeRpc([new DaemonError('connect', 'refused'), { proto: 1 }])
  const ensureCalls = []
  const fixed = 'ab'.repeat(32)
  const supervisor = createDaemonSupervisor({
    port: 43110,
    token: fixed,
    rpcFn,
    ensureFn: makeEnsure(ensureCalls),
  })
  assert.equal(supervisor.token, fixed)
  const result = await supervisor.ensureAlive()
  assert.equal(result.restarted, true)
  assert.equal(result.alive, true)
  assert.equal(ensureCalls[0].token, fixed)
  assert.equal(supervisor.token, fixed)
  assert.equal(calls[0].options.token, fixed)
})

test('f) 轮询：恢复探活后 alive=true，stopPolling 后不再调用', async () => {
  const { rpcFn, calls } = makeRpc([
    new DaemonError('connect', 'down-1'),
    new DaemonError('connect', 'down-2'),
    { proto: 1 },
  ])
  const ensureCalls = []
  const supervisor = createDaemonSupervisor({
    port: 43110,
    probeIntervalMs: 20,
    rpcFn,
    ensureFn: makeEnsure(ensureCalls),
  })
  supervisor.startPolling()
  const deadline = Date.now() + 800
  while (supervisor.alive !== true && Date.now() < deadline) {
    await sleep(10)
  }
  assert.equal(supervisor.alive, true)
  assert.ok(ensureCalls.length >= 1)
  assert.ok(calls.length >= 3)
  const probesAtStop = calls.length
  const ensuresAtStop = ensureCalls.length
  supervisor.stopPolling()
  await sleep(120)
  assert.equal(calls.length, probesAtStop)
  assert.equal(ensureCalls.length, ensuresAtStop)
  await supervisor.stop()
})

test('g) stop()：持有 handle 时清理，未持有时不动任何东西', async () => {
  // 场景 1：首探即成功（外部守护），stop() 不代管
  const ok = makeRpc([{ proto: 1 }])
  const ensureFn1 = async () => {
    throw new Error('ensureFn must not be called')
  }
  const s1 = createDaemonSupervisor({ port: 43110, rpcFn: ok.rpcFn, ensureFn: ensureFn1 })
  await s1.ensureAlive()
  await s1.stop()
  assert.equal(ok.calls.length, 1)

  // 场景 2：重启后持有 handle，stop() 调 fake handle.stop()
  const down = makeRpc([new DaemonError('connect', 'refused'), { proto: 1 }])
  const ensureCalls2 = []
  const ensureFn2 = makeEnsure(ensureCalls2)
  const s2 = createDaemonSupervisor({ port: 43110, rpcFn: down.rpcFn, ensureFn: ensureFn2 })
  await s2.ensureAlive()
  await s2.stop()
  assert.equal(ensureCalls2.length, 1)
  assert.equal(ensureFn2.stopCount(), 1)

  // 场景 3：从未探活，stop() 直接安全返回
  const s3 = createDaemonSupervisor({ port: 43110, rpcFn: ok.rpcFn, ensureFn: ensureFn1 })
  await s3.stop()
  assert.equal(ok.calls.length, 1)
})
