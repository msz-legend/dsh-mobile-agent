// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { buildChannels, isAllowedChannel } from '../lib/channels.js'

test('buildChannels: 组装所有通道并按 base 去重', () => {
  const channels = buildChannels({
    publicBase: 'https://dshmobile.dpdns.org/',
    edgePort: 8787,
    tailscale: { dnsName: 'pc.ts.net.', ip: '100.1.2.3', funnel: { url: 'https://a.ts.net/' } },
    lanAddress: '192.168.1.9',
  })
  assert.deepEqual(
    channels.map((c) => c.base),
    [
      'https://dshmobile.dpdns.org',
      'https://a.ts.net',
      'https://pc.ts.net',
      'http://100.1.2.3:8787',
      'http://192.168.1.9:8787',
    ],
  )
  assert.equal(channels[0].id, 'primary')
  assert.equal(channels[1].kind, 'tailscale')
  assert.equal(channels[4].kind, 'lan')
})

test('buildChannels: 备用公网通道排在 LAN 前并与主通道去重', () => {
  const channels = buildChannels({
    publicBase: 'https://primary.example/',
    backupPublicBase: 'https://backup.example/',
    lanAddress: '192.168.1.9',
  })
  assert.deepEqual(
    channels.map((c) => c.base),
    ['https://primary.example', 'https://backup.example', 'http://192.168.1.9:8787'],
  )
  assert.equal(channels[1].id, 'public-backup')
  assert.equal(channels[1].kind, 'public-backup')

  const deduped = buildChannels({
    publicBase: 'https://same.example/',
    backupPublicBase: 'https://same.example/backup',
  })
  assert.equal(deduped.length, 1)
})

test('buildChannels: 无 Tailscale/无 LAN 时只保留主通道', () => {
  const channels = buildChannels({ publicBase: 'http://127.0.0.1:8787' })
  assert.equal(channels.length, 1)
  assert.equal(channels[0].base, 'http://127.0.0.1:8787')
})

test('buildChannels: 过滤非法 base', () => {
  const channels = buildChannels({ publicBase: 'javascript:alert(1)', lanAddress: '' })
  assert.equal(channels.length, 0)
})

test('isAllowedChannel: 仅白名单内地址可切换', () => {
  const channels = buildChannels({ publicBase: 'https://a.example' })
  assert.equal(isAllowedChannel(channels, 'https://a.example'), true)
  assert.equal(isAllowedChannel(channels, 'https://a.example/'), true)
  assert.equal(isAllowedChannel(channels, ' https://a.example '), true)
  assert.equal(isAllowedChannel(channels, 'https://evil.com'), false)
  assert.equal(isAllowedChannel(channels, undefined), false)
  assert.equal(isAllowedChannel([], 'https://a.example'), false)
})
