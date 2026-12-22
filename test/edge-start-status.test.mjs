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
    assert.equal(result.ok, false, '端口被占用时启动失败')
    assert.equal(Array.isArray(result.errors), true, '结构化错误数组')
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].error, 'EADDRINUSE', '错误码回传（C-2 契约）')
    assert.equal(result.errors[0].address, '127.0.0.1')
    assert.deepEqual(result.bindings, [])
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
    assert.deepEqual(result.errors, [], '成功时 errors 为空数组')
    assert.deepEqual(result.bindings, ['127.0.0.1'])
    await edge.stop()
  })

  blocker.close()
  console.log(`\n${passed} checks passed`)
}

await run()
