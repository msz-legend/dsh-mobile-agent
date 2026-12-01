// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPhoneProfileStore, PROFILE_FIELDS } from '../lib/phone-profile.js'

function validProfile() {
  return {
    brand: 'HONOR', oem: 'MagicOS', api: 29,
    accessibility: true, screenshot: false, writeSettings: false,
    webView: '109.0.0', keepAlive: 'unknown',
    installedApps: ['com.huawei.calendar'], uiTreeReadable: true,
    manual: ['screenshot'], reasons: { screenshot: 'API<30' }
  }
}

test('P1 profile fields match phone canonical set', () => {
  assert.deepEqual([...PROFILE_FIELDS].sort(), [
    'accessibility', 'api', 'brand', 'installedApps', 'keepAlive', 'manual',
    'oem', 'reasons', 'screenshot', 'uiTreeReadable', 'webView', 'writeSettings'
  ].sort())
})

test('P2 store rejects malformed profile and stays unavailable', () => {
  const store = createPhoneProfileStore()
  assert.equal(store.get().available, false)
  assert.equal(store.ingest({ brand: 'HONOR' }).ok, false, 'missing fields rejected')
  assert.equal(store.get().available, false)
})

test('P3 ingest valid profile and expose read-only copy', () => {
  const store = createPhoneProfileStore()
  const r = store.ingest(validProfile())
  assert.equal(r.ok, true)
  const snap = store.get()
  assert.equal(snap.available, true)
  assert.equal(snap.profile.brand, 'HONOR')
  snap.profile.brand = 'MUTATED'
  assert.equal(store.get().profile.brand, 'HONOR', 'returned copy must not mutate cache')
})

test('P4 ingest ignores unknown fields but preserves manual markers', () => {
  const store = createPhoneProfileStore()
  const p = { ...validProfile(), injected: 'evil' }
  assert.equal(store.ingest(p).ok, true)
  assert.equal('injected' in store.get().profile, false)
  assert.deepEqual(store.get().profile.manual, ['screenshot'])
})

test('P5 describe returns compact summary for agent tool', () => {
  const store = createPhoneProfileStore()
  store.ingest(validProfile())
  const d = store.describe()
  assert.match(d, /HONOR/)
  assert.match(d, /api=29/)
  assert.match(d, /screenshot=off/)
})
