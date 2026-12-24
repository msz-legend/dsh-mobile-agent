// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * MCP 连接器：把一组 MCP stdio 服务聚合成统一的工具命名空间。
 *
 * 工具全名格式为 mcp:<服务 id>:<工具名>。服务是外部进程，工具结果是
 * 不可信数据；调用方必须依靠规则白名单与运行时审计来限制使用。
 */
import { createMcpClient, McpError } from './mcp-client.js'

const SERVER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,80}$/

/**
 * 解析 MCP 服务配置（JSON 字符串或数组）。
 * 每项形如 { id, command, args?, env? }；任何一项非法都整体拒绝，避免半配置半运行。
 */
export function parseMcpServerConfig(value) {
  if (value === null || value === undefined || value === '') return []
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new McpError('invalid-mcp-servers', 'MCP 服务配置不是合法 JSON')
    }
  }
  if (!Array.isArray(parsed)) throw new McpError('invalid-mcp-servers', 'MCP 服务配置必须是数组')
  const servers = []
  const seen = new Set()
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new McpError('invalid-mcp-servers', 'MCP 服务条目必须是对象')
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!SERVER_ID.test(id)) throw new McpError('invalid-mcp-servers', `MCP 服务 id 非法：${String(item.id)}`)
    if (seen.has(id)) throw new McpError('invalid-mcp-servers', `MCP 服务 id 重复：${id}`)
    seen.add(id)
    const command = typeof item.command === 'string' ? item.command.trim() : ''
    if (command === '') throw new McpError('invalid-mcp-servers', `MCP 服务 ${id} 缺少命令`)
    const args = item.args === undefined ? [] : item.args
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new McpError('invalid-mcp-servers', `MCP 服务 ${id} 的参数必须是字符串数组`)
    }
    const env = item.env === undefined ? {} : item.env
    if (env === null || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some((entry) => typeof entry !== 'string')) {
      throw new McpError('invalid-mcp-servers', `MCP 服务 ${id} 的环境变量必须是字符串值对象`)
    }
    servers.push({ id, command, args, env })
  }
  return servers
}

/**
 * 创建 MCP 连接器。startAll() 后按服务聚合工具；单个服务失败只记日志，不影响其他服务。
 */
export function createMcpHub({ servers = [], timeoutMs = 10_000, log = () => {}, createClient = createMcpClient } = {}) {
  const clients = new Map()
  const tools = new Map()
  const descriptions = new Map()
  let closed = false

  const startAll = async () => {
    if (closed) throw new McpError('mcp-closed', 'MCP 连接器已关闭')
    for (const server of servers) {
      if (clients.has(server.id)) continue
      const client = createClient({
        id: server.id,
        command: server.command,
        args: server.args,
        env: server.env,
        timeoutMs,
        log,
      })
      try {
        await client.start()
        const list = await client.listTools()
        clients.set(server.id, client)
        tools.set(server.id, list.map((tool) => tool.name))
        for (const tool of list) {
          descriptions.set(
            `mcp:${server.id}:${tool.name}`,
            typeof tool.description === 'string' ? tool.description.trim().slice(0, 200) : '',
          )
        }
        log(`mcp-hub: ${server.id} 已连接，工具 ${list.length} 个`)
      } catch (error) {
        log(`mcp-hub: ${server.id} 连接失败：${error?.message ?? error}`)
        await client.close().catch(() => {})
      }
    }
  }

  const listTools = () => {
    const names = []
    for (const [serverId, list] of tools) {
      for (const name of list) names.push(`mcp:${serverId}:${name}`)
    }
    return names.sort()
  }

  // 工具描述用于下发工具目录；未知工具返回空串而不是抛错。
  const describeTool = (fullName) => descriptions.get(fullName) ?? ''

  const callTool = async (fullName, args = {}, { signal } = {}) => {
    const match = typeof fullName === 'string' ? fullName.match(/^mcp:([a-z0-9][a-z0-9-]{0,31}):(.+)$/) : null
    if (match === null || !TOOL_NAME.test(match[2])) {
      throw new McpError('invalid-mcp-tool-name', `MCP 工具名非法：${String(fullName)}`)
    }
    const client = clients.get(match[1])
    if (client === undefined) throw new McpError('mcp-server-unknown', `MCP 服务未连接：${match[1]}`)
    if (!(tools.get(match[1]) ?? []).includes(match[2])) {
      throw new McpError('mcp-tool-unknown', `MCP 工具不存在：${match[2]}`)
    }
    if (signal?.aborted) throw new McpError('mcp-aborted', 'MCP 调用已中止')
    const call = client.callTool(match[2], args)
    if (signal === undefined) return await call
    return await Promise.race([
      call,
      new Promise((resolve, reject) => {
        const onAbort = () => reject(new McpError('mcp-aborted', 'MCP 调用已中止'))
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  }

  const closeAll = async () => {
    closed = true
    for (const client of clients.values()) {
      await client.close().catch(() => {})
    }
    clients.clear()
    tools.clear()
    descriptions.clear()
  }

  return {
    startAll,
    listTools,
    describeTool,
    callTool,
    closeAll,
    hasServer: (id) => clients.has(id),
    status: () =>
      servers.map((server) => ({
        id: server.id,
        connected: clients.has(server.id),
        tools: tools.get(server.id) ?? [],
      })),
  }
}
