// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * PhoneActivityTracker — 手机实际操作轨迹的按会话暂存与轮次提取。
 *
 * 边界：
 *   - 只采集、只暂存、只在轮次正常完成时把轨迹交给 onExtract；
 *   - 不判断"是否重复 / 该更新还是新建"，那是 LLM 的事（见 skill-learning-worker.js）；
 *   - 不写数据库、不调模型、不阻塞原工具调用；内部异常全部隔离，绝不影响手机操作本身。
 *
 * 为什么按会话暂存而不是每条动作直接入队：一次任务可能下发几十条指令，
 * 沉淀的单位是"这一轮做了什么"，不是单条指令。
 */
import { redactTrace, traceHasSuccessfulAction, MAX_TRACE_ENTRIES } from './skill-learning-schema.js'

/** 会话缓冲上限：单会话最多保留多少个会话（防止长跑进程无限增长）。 */
const MAX_SESSIONS = 256
/** 轮次去重上限。 */
const MAX_FINISHED = 512

const pruneMap = (map, limit) => {
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

const pruneSet = (set, limit) => {
  while (set.size > limit) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
}

const sessionIdOf = (value) => (typeof value === 'string' && value !== '' ? value : '')

const isRootSession = (session) =>
  sessionIdOf(session?.id) !== '' && session?.header?.origin !== 'subagent'

/**
 * @param {object} deps
 * @param {(payload: {sessionId: string, turn: string, trace: object}) => unknown} deps.onExtract
 * @param {(message: string) => void} [deps.log]
 * @param {number} [deps.maxEntries] 单会话轨迹条数上限
 */
export function createPhoneActivityTracker({ onExtract, log = () => {}, maxEntries = MAX_TRACE_ENTRIES } = {}) {
  /** sessionId -> entries[]（按时间顺序，只保留最近 maxEntries 条） */
  const buffers = new Map()
  /** 已提取的轮次：`${sessionId}\u0000${turn}` */
  const finished = new Set()
  let disposed = false

  const bufferOf = (sessionId) => {
    const existing = buffers.get(sessionId)
    if (existing !== undefined) {
      // 刷新 LRU 位置：重新插入到末尾
      buffers.delete(sessionId)
      buffers.set(sessionId, existing)
      return existing
    }
    const created = []
    buffers.set(sessionId, created)
    pruneMap(buffers, MAX_SESSIONS)
    return created
  }

  /**
   * 记录一次已下发到设备控制面的动作。
   * @param {object} entry {sessionId, tool, action, status, errorCode, packageName, payload, plan}
   */
  const record = (entry) => {
    if (disposed) return false
    if (entry === null || typeof entry !== 'object') return false
    const sessionId = sessionIdOf(entry.sessionId)
    if (sessionId === '') return false
    const buffer = bufferOf(sessionId)
    buffer.push(entry)
    if (buffer.length > maxEntries) buffer.splice(0, buffer.length - maxEntries)
    return true
  }

  /** 只读观察也要留作场景证据，但不能单独触发沉淀（由 traceHasSuccessfulAction 判定）。 */
  const extract = (sessionId, turn) => {
    const buffer = buffers.get(sessionId)
    buffers.delete(sessionId)
    if (buffer === undefined || buffer.length === 0) return undefined
    const trace = redactTrace({ entries: buffer })
    if (!traceHasSuccessfulAction(trace)) return undefined
    try {
      const result = onExtract({ sessionId, turn: String(turn), trace })
      // onExtract 允许返回 Promise；拒绝也必须就地吞掉，不能变成未处理拒绝。
      // 返回值继续透出，便于调用方（与测试）等待入队真正落库。
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return result.then(undefined, (error) => log(`phone activity: extract failed: ${error?.message ?? error}`))
      }
    } catch (error) {
      log(`phone activity: extract threw: ${error?.message ?? error}`)
    }
    return undefined
  }

  /**
   * 宿主事件观察者（session/event, global）。
   * 返回 Promise 时表示"本轮轨迹的入队已结束"，宿主可以忽略，测试与诊断可以 await。
   */
  const handle = (session, event) => {
    if (disposed) return undefined
    try {
      if (event?.type !== 'turn/end') return undefined
      if (!isRootSession(session)) return undefined
      const sessionId = session.id
      const reasonKind = event.data?.reason?.kind ?? 'completed'
      const turn = event.data?.turn
      if (turn === undefined || turn === null) return undefined
      const key = `${sessionId}\u0000${turn}`
      if (finished.has(key)) return undefined
      finished.add(key)
      pruneSet(finished, MAX_FINISHED)
      // 非正常完成（出错/中止）的轮次不入队，并丢弃本会话暂存轨迹。
      if (reasonKind !== 'completed') {
        buffers.delete(sessionId)
        return undefined
      }
      return extract(sessionId, turn)
    } catch (error) {
      log(`phone activity: handler failed: ${error?.message ?? error}`)
      return undefined
    }
  }

  return {
    record,
    handle,
    /** 测试与诊断用：当前暂存的会话数。 */
    pendingSessions: () => buffers.size,
    dispose() {
      disposed = true
      buffers.clear()
      finished.clear()
    },
  }
}
