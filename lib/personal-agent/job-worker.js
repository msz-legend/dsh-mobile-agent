// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 持久化任务 worker（PRD M6 / 里程碑 2）。
 *
 * 规则命中后只入队，模型调用在 worker 里执行：
 * - 任务落 SQLite，重启后从 queued 继续；
 * - 失败按指数退避重试，超过上限进死信，可人工重放；
 * - tick() 可手动驱动（测试/管理端点），start()/stop() 走定时轮询。
 */

/**
 * @param {object} options
 * @param {object} options.eventStore createEventStore 实例（必须提供任务队列方法）
 * @param {Record<string, (job: object) => Promise<*>} [options.handlers] 按 jobType 分派
 * @param {string} [options.workerId]
 * @param {number} [options.pollIntervalMs]
 * @param {number} [options.concurrency] 同时执行的任务数（1..8，默认 1）
 * @param {(info: {job: object, errorCode?: string}) => Promise<void>|void} [options.onDead]
 * @param {() => boolean} [options.isPaused] 全局暂停（kill switch）时不再认领新任务
 * @param {(line: string) => void} [options.log]
 */
export function createJobWorker({
  eventStore,
  handlers = {},
  workerId = 'personal-agent',
  pollIntervalMs = 5_000,
  concurrency = 1,
  onDead = () => {},
  isPaused = () => false,
  log = () => {},
} = {}) {
  if (!eventStore || typeof eventStore.claimJob !== 'function') {
    throw Object.assign(new Error('createJobWorker requires an eventStore with job queue methods'), {
      code: 'invalid-event-store',
    })
  }

  let timer = null
  let busy = false
  const parallel = Math.max(1, Math.min(8, Number.isFinite(concurrency) ? Math.floor(concurrency) : 1))
  // 正在执行的任务：jobId -> { controller, waiting }。
  // waiting 表示任务卡在人工审批上：审批不消耗 worker，因此不计入并发名额（M4-F5）。
  const active = new Map()

  const entryOf = (id) => active.get(id) ?? active.get(Number(id)) ?? active.get(String(id))

  const abortAll = () => {
    let count = 0
    for (const entry of active.values()) {
      entry.controller.abort()
      count += 1
    }
    return count
  }

  const abortJob = (id) => {
    // 路由传来的 id 常是字符串，而任务 id 来自 SQLite 是数字：两种形态都查。
    const entry = entryOf(id)
    if (entry === undefined) return false
    entry.controller.abort()
    return true
  }

  /** 标记任务进入/退出审批等待；返回是否命中在途任务。 */
  const markWaiting = (id) => {
    const entry = entryOf(id)
    if (entry === undefined) return false
    entry.waiting = true
    return true
  }

  const markRunning = (id) => {
    const entry = entryOf(id)
    if (entry === undefined) return false
    entry.waiting = false
    return true
  }

  /** 占用并发名额的任务数（等待审批的不算）。 */
  const busyCount = () => {
    let count = 0
    for (const entry of active.values()) if (!entry.waiting) count += 1
    return count
  }

  /** 执行一个任务并落库结果。 */
  const runJob = async (job) => {
    const handler = handlers[job.jobType]
    if (typeof handler !== 'function') {
      const failed = eventStore.failJob(job.id, {
        errorCode: 'unknown-job-type',
        errorMessage: job.jobType,
        // 不退避会在同一次 tick 里立刻重认领同一任务，白耗重试次数。
        backoffMs: 60_000,
      })
      if (failed.status === 'dead') await onDead({ job, errorCode: 'unknown-job-type' })
      return { id: job.id, jobType: job.jobType, status: failed.status }
    }
    const controller = new AbortController()
    active.set(job.id, { controller, waiting: false })
    try {
      const result = await handler(job, { signal: controller.signal })
      eventStore.completeJob(job.id, result ?? null)
      return { id: job.id, jobType: job.jobType, status: 'succeeded' }
    } catch (error) {
      // 停机开关或预算耗尽不是瞬时故障：重试只会白耗次数与预算，直接进死信。
      const permanent = error?.code === 'kill-switch' || error?.code === 'budget-exceeded'
      const failed = eventStore.failJob(job.id, {
        errorCode: error?.code ?? 'job-failed',
        errorMessage: error?.message ?? String(error),
        terminal: permanent,
      })
      log(`job-worker: job ${job.id} (${job.jobType}) failed: ${error?.code ?? ''} ${error?.message ?? error}`)
      if (failed.status === 'dead') await onDead({ job, errorCode: error?.code ?? 'job-failed' })
      return { id: job.id, jobType: job.jobType, status: failed.status, errorCode: error?.code }
    } finally {
      active.delete(job.id)
    }
  }

  /** 处理一批到期任务，返回每条的结局。并发度由 concurrency 决定（默认 1，保持串行）。 */
  const tick = async () => {
    if (busy) return []
    // 全局暂停后不再启动新任务（M7-F6）：队列保持原样，恢复后继续。
    if (isPaused() === true) return []
    busy = true
    try {
      const batch = []
      while (batch.length < parallel) {
        const job = eventStore.claimJob(workerId)
        if (job === null) break
        batch.push(runJob(job))
      }
      const processed = await Promise.all(batch)
      if (processed.length > 0) log(`job-worker: processed ${processed.length} job(s)`)
      return processed
    } finally {
      busy = false
    }
  }

  /**
   * 不等任务完成的一轮认领：定时轮询用。
   * 与 tick 的区别是不把等待审批的任务算进并发，审批期间可以继续跑队列里的其他任务。
   * 返回本轮新启动的任务数。
   */
  const tickDetached = () => {
    if (isPaused() === true) return 0
    let started = 0
    while (busyCount() < parallel) {
      const job = eventStore.claimJob(workerId)
      if (job === null) break
      runJob(job).catch((error) => log(`job-worker: job ${job.id} crashed: ${error?.message ?? error}`))
      started += 1
    }
    return started
  }

  const start = () => {
    if (timer !== null) return
    timer = setInterval(() => {
      try {
        tickDetached()
      } catch (error) {
        log(`job-worker: tick failed: ${error?.message ?? error}`)
      }
    }, pollIntervalMs)
    // 不阻止进程退出。
    if (typeof timer.unref === 'function') timer.unref()
  }

  const stop = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
  }

  const dispose = async () => {
    stop()
    // 等当前 tick 收尾，最多一小段时间。
    for (let i = 0; busy && i < 50; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  return { tick, tickDetached, start, stop, dispose, abortAll, abortJob, markWaiting, markRunning, workerId }
}
