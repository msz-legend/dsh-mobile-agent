// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * C-6：网关日志落盘。
 *
 * 追加写 <storeDir>/logs/bridge.log，超过 2MB 轮转（bridge.log -> bridge.log.1 ->
 * .2 -> .3，最多保留 3 份历史）；写入走异步串行队列，磁盘失败只丢日志、
 * 绝不阻塞或击穿调用方（append 同步返回）。
 *
 * tail(n) 供 GET /logs/tail.json（loopback only）读取最近 n 行。
 */
import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_MAX_BYTES = 2 * 1024 * 1024
const DEFAULT_KEEP = 3
/** 队列上限：磁盘卡死时宁可丢日志也不能让内存无限膨胀。 */
const QUEUE_LIMIT = 2000

export function createGatewayLog({
  dir,
  now = Date.now,
  maxBytes = DEFAULT_MAX_BYTES,
  keep = DEFAULT_KEEP,
}) {
  const logsDir = path.join(String(dir ?? '.'), 'logs')
  const file = path.join(logsDir, 'bridge.log')
  const queue = []
  let draining = false
  let writable = true

  const writeLine = async (line) => {
    fs.mkdirSync(logsDir, { recursive: true })
    try {
      const stat = await fs.promises.stat(file)
      if (stat.size >= maxBytes) await rotate()
    } catch {
      /* 首次写入时文件还不存在：直接落盘 */
    }
    await fs.promises.appendFile(file, line, 'utf8')
  }

  const rotate = async () => {
    // keep 份历史：.2 -> .3（删除），.1 -> .2，当前 -> .1。重命名失败只丢历史不丢当前。
    const oldest = path.join(logsDir, `bridge.log.${keep}`)
    await fs.promises.rm(oldest, { force: true })
    for (let index = keep - 1; index >= 1; index -= 1) {
      const from = path.join(logsDir, `bridge.log.${index}`)
      const to = path.join(logsDir, `bridge.log.${index + 1}`)
      await fs.promises.rename(from, to).catch(() => undefined)
    }
    await fs.promises.rename(file, path.join(logsDir, 'bridge.log.1')).catch(() => undefined)
  }

  const drain = async () => {
    draining = true
    while (queue.length > 0) {
      const line = queue.shift()
      try {
        await writeLine(line)
        writable = true
      } catch {
        // 磁盘满/权限问题：停止落盘直到下一次成功前不无限重试同一条。
        writable = false
        break
      }
    }
    draining = false
  }

  /**
   * C-35：等待当前队列排空（含正在写的一轮）。供正常退出/unload 时收尾，
   * 避免最后几条日志还留在内存里就被进程结束丢掉。永不 reject。
   */
  const flush = async () => {
    try {
      // 若当前没有在排，主动触发一次（队列里可能有 append 后 drain 尚未启动的条目）。
      if (!draining && queue.length > 0) void drain()
      for (let i = 0; i < 100000 && (draining || queue.length > 0); i += 1) {
        await new Promise((resolve) => setImmediate(resolve))
        if (!draining && queue.length > 0) void drain()
        if (!writable && !draining) break // 磁盘不可写：不再无限等
      }
    } catch {
      /* 收尾失败不得影响业务 */
    }
  }

  /** 追加一条日志（同步返回，永不抛错）。parts 与 console.log 参数一致。 */
  const append = (parts) => {
    try {
      if (queue.length >= QUEUE_LIMIT) return
      const text = parts.map((part) => (typeof part === 'string' ? part : String(part))).join(' ')
      queue.push(`${new Date(now()).toISOString()} ${text}\n`)
      if (!draining) void drain()
    } catch {
      /* 日志落盘失败绝不影响业务 */
    }
  }

  /** 读取最近 maxLines 行（供 /logs/tail.json）。文件不存在返回空数组。 */
  const tail = async (maxLines = 200) => {
    try {
      const content = await fs.promises.readFile(file, 'utf8')
      const lines = content.split(/\r?\n/).filter((line) => line !== '')
      const limit = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : 200
      return lines.slice(-limit)
    } catch {
      return []
    }
  }

  const status = () => ({ file, writable, queued: queue.length })

  return { append, tail, status, flush }
}
