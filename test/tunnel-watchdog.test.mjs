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

test('watchdogTick starts a stopped service and notifies the phone', async () => {
  const { deps, calls, notifications } = makeDeps({ state: 'stopped' })
  const state = { streak: 2 }
  const result = await watchdogTick({ storeDir: '/x', config: {}, state, deps })
  assert.equal(result.action, 'start')
  assert.equal(result.ok, true)
  assert.deepEqual(calls, ['start'])
  assert.equal(state.streak, 0)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].title, /恢复/)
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
