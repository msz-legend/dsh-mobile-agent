// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 会话级「AI 控制手机」开关状态。
 *
 * 取代原先的进程级单例 `phoneMode = { enabled: false }`：一个会话开了手机模式，
 * 只影响这个会话（含它派生的子代理吗？不影响 —— 用户拍板每个会话独立），
 * 其它会话仍然看到电脑工具、看不到手机工具。
 *
 * 状态以 sessionId 为键。宿主侧 Agent.id 就是 SessionId
 * （dsh-agent/src/types.ts:16-19 `interface Agent { readonly id: SessionId }`），
 * 所以「按 agent 判定」等价于「按会话判定」。
 *
 * 落盘是可选的：传入 `store`（lib/store.js 的 createStore 实例）时，开关状态写
 * phone-mode.json，重启后恢复；不传时纯内存（测试与降级路径）。
 * 上限 MAX_SESSIONS 条，超出按 updatedAt 淘汰最旧，避免长跑进程无界增长。
 */

const MAX_SESSIONS = 200

export function createPhoneModeStore(options = {}) {
  const store = options.store
  const log = typeof options.log === 'function' ? options.log : () => {}

  /** @type {Map<string, { enabled: boolean, updatedAt: number }>} */
  const sessions = new Map()

  function hydrate() {
    if (typeof store?.readPhoneMode !== 'function') return
    let raw
    try {
      raw = store.readPhoneMode()
    } catch (error) {
      log(`[phone-mode] read failed: ${error?.message ?? error}`)
      return
    }
    const entries = raw?.sessions
    if (entries === null || typeof entries !== 'object') return
    for (const [sessionId, value] of Object.entries(entries)) {
      if (typeof sessionId !== 'string' || sessionId === '') continue
      if (value?.enabled !== true) continue
      sessions.set(sessionId, {
        enabled: true,
        updatedAt: Number.isFinite(value?.updatedAt) ? value.updatedAt : 0,
      })
    }
  }

  function persist() {
    if (typeof store?.writePhoneMode !== 'function') return
    const sessionsOut = {}
    for (const [sessionId, value] of sessions) {
      if (value?.enabled === true) sessionsOut[sessionId] = { enabled: true, updatedAt: value.updatedAt }
    }
    try {
      store.writePhoneMode({ version: 1, sessions: sessionsOut })
    } catch (error) {
      log(`[phone-mode] write failed: ${error?.message ?? error}`)
    }
  }

  function trim() {
    if (sessions.size <= MAX_SESSIONS) return
    const stale = [...sessions.entries()].sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0))
    for (const [sessionId] of stale.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(sessionId)
  }

  const keyOf = (sessionId) => (typeof sessionId === 'string' ? sessionId : sessionId === undefined || sessionId === null ? '' : String(sessionId))

  /** 该会话是否处于手机模式。空/未知会话一律视为关闭（最小权限）。 */
  function isOn(sessionId) {
    const key = keyOf(sessionId)
    if (key === '') return false
    return sessions.get(key)?.enabled === true
  }

  /** 设定该会话的手机模式，返回生效后的布尔值。 */
  function set(sessionId, enabled) {
    const key = keyOf(sessionId)
    if (key === '') return false
    const on = enabled === true
    if (on) sessions.set(key, { enabled: true, updatedAt: Date.now() })
    else sessions.delete(key)
    trim()
    persist()
    return on
  }

  /** 会话销毁时清掉记录，防止 sessionId 复用后误继承旧状态。 */
  function forget(sessionId) {
    const key = keyOf(sessionId)
    if (key === '' || !sessions.has(key)) return false
    sessions.delete(key)
    persist()
    return true
  }

  hydrate()

  return {
    isOn,
    set,
    forget,
    /** 当前处于手机模式的会话 id 列表（供恢复日志与调试）。 */
    enabledSessions: () => [...sessions.keys()],
    count: () => sessions.size,
    persist,
  }
}
