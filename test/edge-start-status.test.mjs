/**
 * C-2：edge 端口占用不再静默 —— start() 返回结构化 {ok, errors:[{address,error}]}，
 * 调用方据此把 EADDRINUSE 等错误写进设置页状态并给可行动文案。
 */
import assert from 'node:assert/strict'
import net from 'node:net'

import { createEdge } from '../lib/edge.js'

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

const run = async () => {
  const blocker = net.createServer()
  const busyPort = await new Promise((resolve) => {
    blocker.listen(0, '127.0.0.1', () => resolve(blocker.address().port))
  })
  const freeEdgePort = await freePort()

  await test('edge start on occupied port returns structured EADDRINUSE', async () => {
    const logs = []
    const edge = createEdge({
      config: { dshPort: 1, edgeHost: '127.0.0.1', edgePort: busyPort, enableLan: false },
      log: (...parts) => logs.push(parts.join(' ')),
      pairing: { authenticate: () => undefined },
      hub: {},
      origins: { markRemote: () => {} },
      hostLogin: { login: async () => [] },
    })
    const result = await edge.start()
    // 本机可能带 Tailscale 网卡（bindAddresses 会自动附加），只对 127.0.0.1 断言 C-2 契约。
    const loopbackError = result.errors.find((entry) => entry.address === '127.0.0.1')
    assert.equal(loopbackError?.error, 'EADDRINUSE', '错误码回传（C-2 契约）')
    assert.equal(result.ok, result.bindings.length > 0, 'ok 与实际绑定数一致')
    assert.equal(result.bindings.includes('127.0.0.1'), false, '被占端口不得计入 bindings')
    await edge.stop()
  })

  await test('edge start on free port returns ok with empty errors', async () => {
    const edge = createEdge({
      config: { dshPort: 1, edgeHost: '127.0.0.1', edgePort: freeEdgePort, enableLan: false },
      log: () => {},
      pairing: { authenticate: () => undefined },
      hub: {},
      origins: { markRemote: () => {} },
      hostLogin: { login: async () => [] },
    })
    const result = await edge.start()
    assert.equal(result.ok, true)
    assert.equal(result.errors.some((entry) => entry.address === '127.0.0.1'), false, '127.0.0.1 无错误')
    assert.equal(result.bindings.includes('127.0.0.1'), true, '127.0.0.1 计入 bindings')
    await edge.stop()
  })

  blocker.close()
  console.log(`\n${passed} checks passed`)
}

await run()
