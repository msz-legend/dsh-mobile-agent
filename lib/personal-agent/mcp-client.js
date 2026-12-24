// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 最小 MCP stdio 客户端（JSON-RPC 2.0，换行分隔帧）。
 *
 * 只做客户端侧：initialize 握手、tools/list、tools/call。服务端发来的请求
 * 一律回 method not found，因为本客户端不声明任何能力。外部进程的输出
 * 始终是不可信数据，调用方必须自行校验结果。
 */
import { spawn as nodeSpawn } from 'node:child_process'

export const MCP_PROTOCOL_VERSION = '2025-06-18'

const MAX_STDERR = 2000
const MAX_FRAME = 1_000_000

export class McpError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'McpError'
    this.code = code
  }
}

/**
 * 创建一个 MCP stdio 客户端。构造时只校验参数，start() 才真正拉起进程。
 */
export function createMcpClient({
  id = 'mcp',
  command,
  args = [],
  env = {},
  cwd = undefined,
  timeoutMs = 10_000,
  log = () => {},
  spawnImpl = nodeSpawn,
} = {}) {
  if (typeof command !== 'string' || command === '') {
    throw new McpError('invalid-mcp-command', 'MCP 服务命令必须是非空字符串')
  }
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
    throw new McpError('invalid-mcp-args', 'MCP 服务参数必须是字符串数组')
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new McpError('invalid-mcp-timeout', 'MCP 请求超时必须为正数')
  }

  let child = null
  let nextId = 1
  let buffer = ''
  let stderr = ''
  const pending = new Map()

  const rejectPending = (code, message) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new McpError(code, message))
    }
    pending.clear()
  }

  const write = (message) => {
    if (child === null || child.stdin === null || child.stdin.destroyed) {
      throw new McpError('mcp-not-connected', 'MCP 服务未连接')
    }
    child.stdin.write(`${JSON.stringify(message)}\n`)
  }

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const requestId = nextId++
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new McpError('mcp-timeout', `MCP 请求超时：${method}`))
      }, timeoutMs)
      timer.unref?.()
      pending.set(requestId, { resolve, reject, timer })
      try {
        write({ jsonrpc: '2.0', id: requestId, method, params })
      } catch (error) {
        pending.delete(requestId)
        clearTimeout(timer)
        reject(error)
      }
    })

  const handleMessage = (message) => {
    if (message === null || typeof message !== 'object') return
    if (typeof message.id === 'number' && (message.result !== undefined || message.error !== undefined)) {
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error !== undefined && message.error !== null) {
        entry.reject(new McpError('mcp-rpc-error', String(message.error.message ?? 'RPC 错误')))
      } else {
        entry.resolve(message.result)
      }
      return
    }
    // 服务端发来的请求：本客户端不提供任何能力，统一拒绝。
    if (typeof message.id === 'number' && typeof message.method === 'string') {
      try {
        write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'method not found' } })
      } catch {
        // 连接已断开，忽略。
      }
    }
  }

  const onData = (chunk) => {
    buffer += chunk.toString('utf8')
    if (buffer.length > MAX_FRAME && !buffer.includes('\n')) {
      rejectPending('mcp-frame-too-large', 'MCP 服务输出帧过大')
      child?.kill?.()
      return
    }
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line === '') continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        log(`mcp[${id}]: 忽略非法 JSON 帧`)
        continue
      }
      handleMessage(message)
    }
  }

  const start = async () => {
    if (child !== null) return
    const spawned = spawnImpl(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      cwd,
    })
    child = spawned
    spawned.stdout.on('data', onData)
    spawned.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-MAX_STDERR)
    })
    spawned.on('exit', (code, signal) => {
      child = null
      rejectPending('mcp-exited', `MCP 服务已退出 (code=${code}, signal=${signal})${stderr === '' ? '' : `：${stderr}`}`)
    })
    spawned.on('error', (error) => {
      child = null
      rejectPending('mcp-spawn-failed', `MCP 服务启动失败：${error.message}`)
    })
    await new Promise((resolve, reject) => {
      spawned.once('spawn', resolve)
      spawned.once('error', (error) => reject(new McpError('mcp-spawn-failed', `MCP 服务启动失败：${error.message}`)))
    })
    await request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      clientInfo: { name: 'dsh-personal-agent', version: '0' },
    })
    write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  }

  const listTools = async () => {
    const result = await request('tools/list', {})
    const tools = Array.isArray(result?.tools) ? result.tools : []
    return tools.map((tool) => ({
      name: String(tool?.name ?? ''),
      description: typeof tool?.description === 'string' ? tool.description : '',
      inputSchema: tool?.inputSchema ?? { type: 'object' },
    }))
  }

  const callTool = async (name, toolArgs = {}) => {
    const result = await request('tools/call', { name, arguments: toolArgs })
    const content = Array.isArray(result?.content) ? result.content : []
    const text = content
      .filter((item) => item?.type === 'text')
      .map((item) => String(item.text ?? ''))
      .join('\n')
    if (result?.isError === true) {
      throw new McpError('mcp-tool-error', text === '' ? `MCP 工具执行失败：${name}` : text)
    }
    return { content, text, structured: result?.structuredContent ?? null }
  }

  const close = async () => {
    const target = child
    child = null
    rejectPending('mcp-closed', 'MCP 客户端已关闭')
    if (target === null) return
    try {
      target.stdin?.end()
    } catch {
      // 忽略已关闭的输入流。
    }
    target.kill?.()
  }

  return {
    id,
    start,
    listTools,
    callTool,
    close,
    get connected() {
      return child !== null
    },
  }
}
