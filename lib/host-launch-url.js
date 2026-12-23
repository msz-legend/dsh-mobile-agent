// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 宿主登录入口发现。
 *
 * DSH 0.3.0-rc.1 起 Connection 移除了 `authenticatedUrl()`：进程启动 token 改由
 * Token 插件通过同步事件 `webserver/entry-url` 贡献一条带 `?token=…` 的签名入口。
 *
 * 这里在该事件上做一次同步收集，取出 token 后拼回 loopback URL。必须拼回
 * loopback 而不是直接用公告地址：edge 反代时把 Host 改写成 127.0.0.1:<port>，
 * 宿主签发的 cookie audience 必须与之相同，重放才不会被判为另一个 authority。
 *
 * 旧版 DSH 没有 Token 插件时回退到 `connection.authenticatedUrl()`，
 * 保证插件在跨版本升级时仍然可用。
 */

const ENTRY_URL_EVENT = 'webserver/entry-url'
const TOKEN_QUERY = 'token'

/**
 * @param {object} deps
 * @param {object} deps.ctx Cordis 上下文（用于重放 entry-url 事件）
 * @param {object} deps.webServer 宿主 webServer 服务（事件目标）
 * @param {object} [deps.connection] 宿主 connection 服务（旧 API 回退）
 * @param {number} deps.port 宿主 webServer 监听端口
 * @param {(message: string) => void} [deps.log]
 * @returns {string | undefined} 带 token 的宿主根 URL；拿不到时 undefined
 */
export function resolveLaunchUrl({ ctx, webServer, connection, port, log }) {
  const base = `http://127.0.0.1:${port}/`

  // 新 API：Token 插件同步把 `{ label: 'dsh web', url: '...?token=…' }` push 进 entries。
  const entries = []
  try {
    if (typeof ctx?.emit === 'function') {
      // 优先按宿主 webServer 事件目标分发，与宿主自身 `emit(webServer, ...)` 完全一致。
      ctx.emit(webServer, ENTRY_URL_EVENT, base, entries)
      // webServer 服务被热更新后，旧引用上的 Context.filter 可能过滤掉当前 Token 插件的监听器；
      // 此时退化为无目标分发（绕过 filter），同样能同步收集到 entry-url。
      if (entries.length === 0) ctx.emit(ENTRY_URL_EVENT, base, entries)
      if (entries.length === 0) log?.('entry-url returned no entries')
      for (const entry of entries) {
        const raw = entry?.url
        if (typeof raw !== 'string' || raw === '') continue
        let token
        try {
          token = new URL(raw, base).searchParams.get(TOKEN_QUERY)
        } catch {
          continue
        }
        if (token === null || token === '') continue
        const url = new URL(base)
        url.searchParams.set(TOKEN_QUERY, token)
        return url.href
      }
    }
  } catch (error) {
    log?.(`entry-url unavailable: ${error?.message ?? error}`)
  }

  // 旧 API：Connection.authenticatedUrl()，仍保留跨版本兼容。
  try {
    if (typeof connection?.authenticatedUrl === 'function') {
      return connection.authenticatedUrl(base)
    }
  } catch (error) {
    log?.(`authenticatedUrl unavailable: ${error?.message ?? error}`)
  }

  return undefined
}
