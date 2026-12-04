// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
//
// cloudflared QUIC→http2 降级决策的单测：纯函数 isQuicFailureText / nextProtocol。
import assert from 'node:assert/strict'
import { isQuicFailureText, nextProtocol } from '../lib/cloudflared.js'

let checks = 0
const check = (label, fn) => {
  fn()
  checks += 1
  console.log(`ok  ${label}`)
}

check('isQuicFailureText: QUIC 典型失败输出命中', () => {
  assert.equal(isQuicFailureText('control stream error: context deadline exceeded'), true)
  assert.equal(isQuicFailureText('ERR_QUIC_PROTOCOL_ERROR'), true)
  assert.equal(isQuicFailureText('timeout: no recent network activity'), true)
  assert.equal(isQuicFailureText('failed to dial udp 198.41.192.7:7844'), true)
  assert.equal(isQuicFailureText('Failed to create connection to Cloudflare edge'), true)
})

check('isQuicFailureText: 非 QUIC 失败/正常输出不命中', () => {
  assert.equal(isQuicFailureText('Registered tunnel connection (http2)'), false)
  assert.equal(isQuicFailureText(''), false)
  assert.equal(isQuicFailureText(undefined), false)
  assert.equal(isQuicFailureText(null), false)
})

check('nextProtocol: 未达阈值不降级', () => {
  assert.equal(nextProtocol({ configProtocol: '', protocolOverride: undefined, quicFailures: 2 }), undefined)
})

check('nextProtocol: 自动协议连败 3 次降级 http2', () => {
  assert.equal(nextProtocol({ configProtocol: '', protocolOverride: undefined, quicFailures: 3 }), 'http2')
  assert.equal(nextProtocol({ configProtocol: 'quic', protocolOverride: undefined, quicFailures: 5 }), 'http2')
})

check('nextProtocol: 已是 http2（配置或已降级）不再降级', () => {
  assert.equal(nextProtocol({ configProtocol: 'http2', protocolOverride: undefined, quicFailures: 99 }), undefined)
  assert.equal(nextProtocol({ configProtocol: 'quic', protocolOverride: 'http2', quicFailures: 99 }), undefined)
})

console.log(`cloudflared-fallback: ${checks} checks passed`)
