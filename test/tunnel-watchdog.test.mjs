// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  decideWatchdogAction,
  startTunnelWatchdog,
  UNREACHABLE_STREAK_LIMIT,
  watchdogTick,
} from '../lib/tunnel-watchdog.js'

test('decideWatchdogAction skips when the tunnel is not service-managed', () => {
  assert.deepEqual(decideWatchdogAction({ serviceManaged: false, state: 'stopped', streak: 0 }), { action: 'skip', streak: 0 })
})

test('decideWatchdogAction starts a stopped or missing service immediately', () => {
  assert.equal(decideWatchdogAction({ serviceManaged: true, state: 'stopped' }).action, 'start')
  assert.equal(decideWatchdogAction({ serviceManaged: true, state: 'missing' }).action, 'start')
})

test('decideWatchdogAction holds on transient states and healthy probes', () => {
  assert.equal(decideWatchdogAction({ serviceManaged: true, state: 'pending' }).action, 'hold')
  assert.equal(decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: true }).action, 'none')
})

test('decideWatchdogAction escalates unreachable streaks to restart at the limit', () => {
  for (let streak = 0; streak < UNREACHABLE_STREAK_LIMIT - 1; streak += 1) {
    const d = decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: false, streak })
    assert.equal(d.action, 'hold')
    assert.equal(d.streak, streak + 1)
  }
  const final = decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: false, streak: UNREACHABLE_STREAK_LIMIT - 1 })
  assert.equal(final.action, 'restart')
  assert.equal(final.streak, 0)
})

// 2026-12-30 复盘：夜间 PC→CF 边缘链路抖动被误判为隧道死亡。网络层失败域
//（dns/connect/timeout）→ wait 静默等待，清零 streak；只有边缘可达但隧道死
//（http5xx）才继续走 streak 升级重启。
test('decideWatchdogAction waits silently on network-layer failure domains', () => {
  for (const domain of ['dns', 'connect', 'timeout']) {
    const d = decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: false, probeDomain: domain, streak: 2 })
    assert.deepEqual(d, { action: 'wait', streak: 0, domain })
  }
})

test('decideWatchdogAction still escalates http5xx failures to restart', () => {
  const hold = decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: false, probeDomain: 'http5xx', streak: 1 })
  assert.deepEqual(hold, { action: 'hold', streak: 2 })
  const restart = decideWatchdogAction({ serviceManaged: true, state: 'running', probeOk: false, probeDomain: 'http5xx', streak: UNREACHABLE_STREAK_LIMIT - 1 })
  assert.equal(restart.action, 'restart')
})

const makeDeps = (over = {}) => {
  const calls = []
  const notifications = []
  const deps = {
    readTunnelFile: () => ({ serviceManaged: true, publicBase: 'https://t.example' }),
    serviceState: async () => over.state ?? 'running',
    probe: async () => {
      calls.push('probe')
      return over.probeOk ?? true
    },
    startService: async () => {
      calls.push('start')
      return over.startOk ?? true
    },
    restartService: async () => {
      calls.push('restart')
      return over.restartOk ?? true
    },
    notify: (p) => notifications.push(p),
    log: () => {},
    ...over.deps,
  }
  return { deps, calls, notifications }
}

test('watchdogTick does nothing when serviceManaged is false', async () => {
  const { deps, calls } = makeDeps({ state: 'stopped', deps: { readTunnelFile: () => ({ serviceManaged: false }) } })
  const state = { streak: 0 }
  const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
  assert.equal(result.action, 'skip')
  assert.equal(calls.length, 0)
  assert.equal(state.lastAction, 'skip')
})

// 2026-12-30 静默重连：修复动作不再推手机通知，只留日志与 state.lastFix。
test('watchdogTick starts a stopped service silently', async () => {
  const { deps, calls, notifications } = makeDeps({ state: 'stopped' })
  const state = { streak: 2 }
  const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
  assert.equal(result.action, 'start')
  assert.equal(result.ok, true)
  assert.deepEqual(calls, ['start'])
  assert.equal(state.streak, 0)
  assert.equal(notifications.length, 0)
  assert.equal(state.lastFix.action, 'start')
  assert.equal(state.lastFix.ok, true)
})

test('watchdogTick restarts only after the unreachable streak limit', async () => {
  const state = { streak: 0 }
  for (let i = 0; i < UNREACHABLE_STREAK_LIMIT; i += 1) {
    const { deps, calls } = makeDeps({ state: 'running', probeOk: false })
    const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
    if (i < UNREACHABLE_STREAK_LIMIT - 1) {
      assert.equal(result.action, 'hold')
      assert.deepEqual(calls, ['probe'])
    } else {
      assert.equal(result.action, 'restart')
      assert.deepEqual(calls, ['probe', 'restart'])
    }
  }
  assert.equal(state.streak, 0)
})

test('watchdogTick resets the streak once the public probe succeeds', async () => {
  const state = { streak: 2 }
  const { deps } = makeDeps({ state: 'running', probeOk: true })
  const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
  assert.equal(result.action, 'none')
  assert.equal(state.streak, 0)
  assert.equal(state.lastProbeOk, true)
})

// 网络层失败域：tick 返回 wait，不重启、不通知，连续多轮也静默。
test('watchdogTick waits silently on network-layer probe failures', async () => {
  const state = { streak: 0, restartBackoffUntil: 0 }
  for (let i = 0; i < 5; i += 1) {
    const { deps, calls, notifications } = makeDeps({
      state: 'running',
      deps: {
        probe: async () => {
          calls.push('probe')
          return { ok: false, domain: 'connect' }
        },
      },
    })
    const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
    assert.equal(result.action, 'wait')
    assert.deepEqual(calls, ['probe'])
    assert.equal(notifications.length, 0)
  }
  assert.equal(state.streak, 0)
  assert.equal(state.lastAction, 'wait')
  assert.equal(state.lastProbeDomain, 'connect')
})

// 边缘可达但隧道死（http5xx）：维持原有 streak 升级重启语义。
test('watchdogTick still restarts on http5xx failures after the streak limit', async () => {
  const state = { streak: 0 }
  let action = ''
  for (let i = 0; i < UNREACHABLE_STREAK_LIMIT; i += 1) {
    const { deps, calls } = makeDeps({
      state: 'running',
      deps: {
        probe: async () => {
          calls.push('probe')
          return { ok: false, domain: 'http5xx' }
        },
      },
    })
    const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
    action = result.action
    if (i < UNREACHABLE_STREAK_LIMIT - 1) {
      assert.equal(result.action, 'hold')
      assert.deepEqual(calls, ['probe'])
    } else {
      assert.equal(result.action, 'restart')
      assert.deepEqual(calls, ['probe', 'restart'])
    }
  }
  assert.equal(state.streak, 0)
  assert.equal(state.lastProbeDomain, 'http5xx')
})

// 旧契约兼容：布尔探测结果仍走原 streak 升级路径（不会误入 wait）。
test('watchdogTick keeps the legacy boolean probe contract', async () => {
  const state = { streak: 0 }
  const { deps, calls } = makeDeps({
    state: 'running',
    deps: {
      probe: async () => {
        calls.push('probe')
        return false
      },
    },
  })
  const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
  assert.equal(result.action, 'hold')
  assert.deepEqual(calls, ['probe'])
  assert.equal(state.streak, 1)
})

// 2026-12-30 事故回归：restart 失败（如 DSH 非管理员、sc stop 被拒）后旧实现
// 每 3 分钟重复尝试并推送通知，无限刷屏。现在失败进入 30 分钟退避且全程静默。
test('watchdogTick backs off after a failed fix and defers retries until the probe recovers', async () => {
  const state = { streak: UNREACHABLE_STREAK_LIMIT - 1 }
  const first = makeDeps({ state: 'running', probeOk: false, restartOk: false })
  const r1 = await watchdogTick({ storeDir: '/x', config: {}, state, deps: first.deps })
  assert.equal(r1.action, 'restart')
  assert.equal(r1.ok, false)
  assert.ok(state.restartBackoffUntil > Date.now(), `backoff set: ${state.restartBackoffUntil}`)
  assert.equal(first.notifications.length, 0)
  assert.deepEqual(first.calls, ['probe', 'restart'])

  // restart 决策已把 streak 归零：重新攒满失败轮次，验证退避闸门拦住修复动作。
  state.streak = UNREACHABLE_STREAK_LIMIT - 1
  const second = makeDeps({ state: 'running', probeOk: false })
  const r2 = await watchdogTick({ storeDir: '/x', config: {}, state, deps: second.deps })
  assert.equal(r2.action, 'backoff')
  assert.deepEqual(second.calls, ['probe'])
  assert.equal(second.notifications.length, 0)

  const third = makeDeps({ state: 'running', probeOk: true })
  const r3 = await watchdogTick({ storeDir: '/x', config: {}, state, deps: third.deps })
  assert.equal(r3.action, 'none')
  assert.equal(state.restartBackoffUntil, 0)
})

test('startTunnelWatchdog exposes state and a one-shot tick for tests', async () => {
  const { deps, calls } = makeDeps({ state: 'stopped' })
  let stopped = false
  const timerFactory = { stop: () => { stopped = true } }
  const wd = startTunnelWatchdog({ storeDir: '/x', config: {}, deps, timerFactory })
  await wd.tickOnce()
  assert.deepEqual(calls, ['start'])
  assert.equal(wd.state.lastAction, 'start')
  wd.stop()
  assert.equal(stopped, true)
})

test('startTunnelWatchdog never overlaps ticks', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const { deps, calls } = makeDeps({
    state: 'stopped',
    deps: {
      startService: async () => {
        calls.push('start')
        await gate
        return true
      },
    },
  })
  const wd = startTunnelWatchdog({ storeDir: '/x', config: {}, deps, timerFactory: { stop: () => {} } })
  const first = wd.tickOnce()
  await wd.tickOnce() // 上一轮未结束：应直接跳过
  assert.equal(calls.length, 1)
  release()
  await first
})
