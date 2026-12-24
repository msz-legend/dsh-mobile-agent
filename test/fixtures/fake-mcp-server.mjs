// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 测试用的最小 MCP stdio 服务端：支持 initialize、tools/list，
 * 以及 echo / fail / slow 三个工具（slow 故意不回复，用于超时用例）。
 */
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)

const TOOLS = [
  { name: 'echo', description: '回显参数', inputSchema: { type: 'object' } },
  { name: 'fail', description: '总是失败', inputSchema: { type: 'object' } },
  { name: 'slow', description: '从不回复', inputSchema: { type: 'object' } },
  { name: 'rpc-error', description: '返回 JSON-RPC 错误', inputSchema: { type: 'object' } },
]

let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString('utf8')
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    const message = JSON.parse(line)
    if (message.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-mcp', version: '1' },
        },
      })
    } else if (message.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } })
    } else if (message.method === 'tools/call') {
      const name = message.params?.name
      if (name === 'echo') {
        send({
          jsonrpc: '2.0',
          id: message.id,
          result: { content: [{ type: 'text', text: `echo:${JSON.stringify(message.params.arguments)}` }] },
        })
      } else if (name === 'fail') {
        send({ jsonrpc: '2.0', id: message.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } })
      } else if (name === 'rpc-error') {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unknown tool' } })
      }
      // slow：故意不回复，交给客户端超时。
    }
    // 通知（没有 id）一律忽略。
  }
})

process.stdin.on('end', () => process.exit(0))
