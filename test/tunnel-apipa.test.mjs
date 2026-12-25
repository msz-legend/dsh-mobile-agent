// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 回归：Tailscale 网卡隧道未连接时掉到 APIPA（169.254/16）自配地址，
// tailscaleAddresses() 必须跳过它——绑定链路本地地址等于把服务暴露在本地链路，
// 且会让 enableLan:false + 端口占用的场景被假地址掩盖（edge 返回 ok:true）。
import assert from 'node:assert/strict'
import os from 'node:os'
import { tailscaleAddresses, lanAddresses } from '../lib/tunnel.js'

const interfaces = os.networkInterfaces()
const tailscaleNames = Object.keys(interfaces).filter((name) => /tailscale/i.test(name))
const collected = tailscaleNames.flatMap((name) => (interfaces[name] ?? []).map((entry) => ({ name, ...entry })))
const hasApipaOnTailscale = collected.some((entry) => entry.family === 'IPv4' && entry.address.startsWith('169.254.'))

const addresses = tailscaleAddresses()
for (const address of addresses) {
  assert.equal(address.startsWith('169.254.'), false, `APIPA 地址 ${address} 不得进入 Tailscale 绑定列表`)
}

// 对照：lanAddresses 一向过滤 APIPA（既有行为），这里只做语义锁定。
for (const entry of lanAddresses()) {
  assert.equal(entry.address.startsWith('169.254.'), false)
}

// 本机存在 APIPA Tailscale 地址时，上面的断言才有约束力；没有时记录环境事实，避免假绿。
console.log(`tunnel apipa guard: PASS (tailscale interfaces=${tailscaleNames.length}, apipa-on-tailscale=${hasApipaOnTailscale}, bindings=[${addresses.join(', ')}])`)
