// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * MCP stdio 客户端：握手、工具列表、调用、错误与超时。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createMcpClient, McpError } from '../lib/personal-agent/mcp-client.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const serverPath = path.join(here, 'fixtures', 'fake-mcp-server.mjs')

test('MCP 客户端：参数校验', () => {
  assert.throws(() => createMcpClient({ command: '' }), (error) => error instanceof McpError && error.code === 'invalid-mcp-command')
  assert.throws(() => createMcpClient({ command: 'node', args: [1] }), (error) => error.code === 'invalid-mcp-args')
  assert.throws(() => createMcpClient({ command: 'node', timeoutMs: 0 }), (error) => error.code === 'invalid-mcp-timeout')
})

test('MCP 客户端：握手、列工具、调用与超时', async () => {
  const client = createMcpClient({
    id: 'fake',
    command: process.execPath,
    args: [serverPath],
    timeoutMs: 800,
  })
  try {
    assert.equal(client.connected, false)
    await client.start()
    assert.equal(client.connected, true)

    const tools = await client.listTools()
    assert.deepEqual(tools.map((tool) => tool.name), ['echo', 'fail', 'slow', 'rpc-error'])

    const echoed = await client.callTool('echo', { hi: 1 })
    assert.equal(echoed.text, 'echo:{"hi":1}')

    await assert.rejects(client.callTool('fail'), (error) => error.code === 'mcp-tool-error' && error.message === 'boom')
    await assert.rejects(client.callTool('slow'), (error) => error.code === 'mcp-timeout')
    await assert.rejects(client.callTool('rpc-error'), (error) => error.code === 'mcp-rpc-error')
  } finally {
    await client.close()
  }
  assert.equal(client.connected, false)
})

test('MCP 客户端：命令不存在时启动失败', async () => {
  const client = createMcpClient({ command: 'dsh-definitely-not-a-real-binary', timeoutMs: 500 })
  await assert.rejects(client.start(), (error) => error.code === 'mcp-spawn-failed')
})

test('MCP 客户端：未连接调用被拒绝', async () => {
  const client = createMcpClient({ command: process.execPath, args: [serverPath], timeoutMs: 500 })
  await assert.rejects(client.callTool('echo'), (error) => error.code === 'mcp-not-connected')
  await assert.rejects(client.listTools(), (error) => error.code === 'mcp-not-connected')
  await client.close()
})

test('MCP 客户端：服务端提前退出时握手失败', async () => {
  const client = createMcpClient({ command: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 800 })
  await assert.rejects(client.start(), (error) => error.code === 'mcp-exited')
  await client.close()
})

test('MCP 客户端：服务端请求被拒绝、坏帧、超大帧、stderr 与关闭异常', async () => {
  const { EventEmitter } = await import('node:events')
  const lines = []
  const written = []
  const child = new EventEmitter()
  child.stdin = {
    write: (chunk) => {
      const text = String(chunk)
      written.push(text)
      const message = JSON.parse(text.trim())
      if (message.method === 'initialize') {
        setImmediate(() =>
          child.stdout.emit(
            'data',
            Buffer.from(
              JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake', version: '1' } } }) + '\n',
            ),
          ),
        )
      }
      return true
    },
    end: () => {
      throw new Error('closed')
    },
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.killed = false
  child.kill = () => {
    child.killed = true
  }
  const client = createMcpClient({ command: 'fake', spawnImpl: () => child, log: (line) => lines.push(line), timeoutMs: 500 })
  const starting = client.start()
  setImmediate(() => child.emit('spawn'))
  await starting

  // 服务端反向请求：本客户端不声明能力，统一回 -32601。
  child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' }) + '\n'))
  assert.ok(written.some((line) => {
    const message = JSON.parse(line)
    return message.id === 7 && message.error?.code === -32601
  }))
  // 非法 JSON 帧只记日志。
  child.stdout.emit('data', Buffer.from('not json\n'))
  assert.ok(lines.some((line) => line.includes('忽略非法 JSON 帧')))
  // stderr 被累积（不进入正常响应）。
  child.stderr.emit('data', Buffer.from('warn'))
  // 超大帧：拒绝挂起请求并结束进程。
  const pending = client.callTool('echo').catch((error) => error)
  child.stdout.emit('data', Buffer.from('x'.repeat(1_000_002)))
  const error = await pending
  assert.equal(error.code, 'mcp-frame-too-large')
  assert.equal(child.killed, true)
  await client.close()
})
