// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * MCP 连接器：配置解析、工具命名空间、单服务失败隔离与调用错误。
 * 用真实 stdio 子进程（测试夹具），不访问网络。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMcpHub, parseMcpServerConfig } from '../lib/personal-agent/mcp-hub.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverPath = path.join(here, 'fixtures', 'fake-mcp-server.mjs')

const serverConfig = (id = 'fake') => ({ id, command: process.execPath, args: [serverPath] })

test('MCP 配置解析：合法输入与整体拒绝', () => {
  assert.deepEqual(parseMcpServerConfig(undefined), [])
  assert.deepEqual(parseMcpServerConfig(JSON.stringify([{ id: 'a', command: 'node', args: ['x'], env: { K: 'v' } }])), [
    { id: 'a', command: 'node', args: ['x'], env: { K: 'v' } },
  ])
  assert.deepEqual(parseMcpServerConfig([{ id: 'a', command: 'node' }])[0].args, [])
  assert.throws(() => parseMcpServerConfig('{not json'), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig({ id: 'a', command: 'node' }), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig([{ id: 'A', command: 'node' }]), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig([serverConfig(), serverConfig()]), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig([{ id: 'a' }]), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig([{ id: 'a', command: 'node', args: [1] }]), (error) => error.code === 'invalid-mcp-servers')
  assert.throws(() => parseMcpServerConfig([{ id: 'a', command: 'node', env: { K: 1 } }]), (error) => error.code === 'invalid-mcp-servers')
})

test('工具描述可查询：用于下发工具目录', async () => {
  const hub = createMcpHub({
    servers: [{ id: 'demo', command: 'node' }],
    createClient: () => ({
      start: async () => {},
      listTools: async () => [{ name: 'echo', description: '回显文本' }, { name: 'plain' }],
      callTool: async () => ({}),
      close: async () => {},
    }),
  })
  await hub.startAll()
  assert.deepEqual(hub.listTools(), ['mcp:demo:echo', 'mcp:demo:plain'])
  assert.equal(hub.describeTool('mcp:demo:echo'), '回显文本')
  assert.equal(hub.describeTool('mcp:demo:plain'), '')
  assert.equal(hub.describeTool('mcp:demo:missing'), '')
  await hub.closeAll()
  assert.equal(hub.describeTool('mcp:demo:echo'), '')
})

test('MCP 连接器：启动、工具命名空间、调用与错误', async () => {
  const hub = createMcpHub({ servers: [serverConfig()], timeoutMs: 800 })
  try {
    await hub.startAll()
    assert.equal(hub.hasServer('fake'), true)
    assert.deepEqual(hub.listTools(), ['mcp:fake:echo', 'mcp:fake:fail', 'mcp:fake:rpc-error', 'mcp:fake:slow'])
    assert.deepEqual(hub.status(), [{ id: 'fake', connected: true, tools: ['echo', 'fail', 'slow', 'rpc-error'] }])

    const echoed = await hub.callTool('mcp:fake:echo', { n: 1 })
    assert.equal(echoed.text, 'echo:{"n":1}')

    await assert.rejects(hub.callTool('mcp:nope:echo'), (error) => error.code === 'mcp-server-unknown')
    await assert.rejects(hub.callTool('mcp:fake:nope'), (error) => error.code === 'mcp-tool-unknown')
    await assert.rejects(hub.callTool('bad-name'), (error) => error.code === 'invalid-mcp-tool-name')

    const controller = new AbortController()
    controller.abort()
    await assert.rejects(hub.callTool('mcp:fake:echo', {}, { signal: controller.signal }), (error) => error.code === 'mcp-aborted')
  } finally {
    await hub.closeAll()
  }
  assert.deepEqual(hub.status(), [{ id: 'fake', connected: false, tools: [] }])
})

test('MCP 连接器：单个服务失败不影响其他服务', async () => {
  const logs = []
  const hub = createMcpHub({
    servers: [{ id: 'broken', command: 'dsh-definitely-not-a-real-binary' }, serverConfig('good')],
    timeoutMs: 800,
    log: (line) => logs.push(line),
  })
  try {
    await hub.startAll()
    assert.equal(hub.hasServer('broken'), false)
    assert.equal(hub.hasServer('good'), true)
    assert.ok(logs.some((line) => line.includes('broken') && line.includes('连接失败')))
  } finally {
    await hub.closeAll()
    await assert.rejects(hub.startAll(), (error) => error.code === 'mcp-closed')
  }
})
