// 运行指标聚合：把 Run Ledger 的原始行折算成成功率、耗时分位与 token 用量。

const percentile = (sorted, p) => {
  if (sorted.length === 0) return null
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]
}

export const aggregateRuns = (runs = []) => {
  const durations = []
  const latencies = []
  let succeeded = 0
  let failed = 0
  let unfinished = 0
  let inputTokens = 0
  let outputTokens = 0
  for (const run of runs) {
    inputTokens += Number(run.inputTokens) || 0
    outputTokens += Number(run.outputTokens) || 0
    if (run.status === 'succeeded') succeeded += 1
    else if (run.status === 'failed') failed += 1
    else unfinished += 1
    if (typeof run.startedAt === 'number' && typeof run.finishedAt === 'number') {
      durations.push(run.finishedAt - run.startedAt)
    }
    if (typeof run.latencyMs === 'number' && run.latencyMs > 0) latencies.push(run.latencyMs)
  }
  durations.sort((a, b) => a - b)
  latencies.sort((a, b) => a - b)
  const finished = succeeded + failed
  return {
    runs: runs.length,
    succeeded,
    failed,
    unfinished,
    successRate: finished === 0 ? null : Math.round((succeeded / finished) * 1000) / 1000,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    modelP50Ms: percentile(latencies, 50),
    modelP95Ms: percentile(latencies, 95),
    inputTokens,
    outputTokens,
  }
}

/** 按维度分组聚合：用于按规则、按模型看调用量与 token 成本。 */
export const groupRuns = (runs = [], selector) => {
  const groups = new Map()
  for (const run of runs) {
    const key = selector(run)
    const name = typeof key === 'string' && key !== '' ? key : 'unknown'
    if (!groups.has(name)) groups.set(name, [])
    groups.get(name).push(run)
  }
  return [...groups.entries()].map(([key, list]) => ({ key, ...aggregateRuns(list) }))
}

const countBy = (items, selector) => {
  const counts = {}
  for (const item of items) {
    const key = selector(item)
    if (typeof key !== 'string' || key === '') continue
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

/** 事件到达延迟与类型分布：到达延迟 = receivedAt - occurredAt。 */
export const summarizeEvents = (events = []) => {
  const latencies = []
  for (const event of events) {
    if (Number.isFinite(event.occurredAt) && Number.isFinite(event.receivedAt) && event.receivedAt >= event.occurredAt) {
      latencies.push(event.receivedAt - event.occurredAt)
    }
  }
  latencies.sort((a, b) => a - b)
  return {
    events: events.length,
    byType: countBy(events, (event) => event.type),
    p50ArrivalMs: percentile(latencies, 50),
    p95ArrivalMs: percentile(latencies, 95),
  }
}

/** 规则决策分布：命中率与最常见的原因。 */
export const summarizeDecisions = (decisions = []) => {
  const byOutcome = countBy(decisions, (decision) => decision.outcome)
  const byReason = countBy(decisions, (decision) => decision.reason)
  const topReasons = Object.entries(byReason)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }))
  return { decisions: decisions.length, byOutcome, topReasons }
}

/** 审批统计：通过率只算已给出结论的审批。 */
export const summarizeApprovals = (approvals = []) => {
  const byStatus = countBy(approvals, (approval) => approval.status)
  const approved = byStatus.approved ?? 0
  const denied = byStatus.denied ?? 0
  // 等待时长只看真正做出结论的审批，p50/p95 帮助判断审批链路是否卡住。
  const waits = approvals
    .filter(
      (approval) =>
        Number.isFinite(approval.requestedAt) && Number.isFinite(approval.decidedAt) && approval.decidedAt >= approval.requestedAt,
    )
    .map((approval) => approval.decidedAt - approval.requestedAt)
    .sort((a, b) => a - b)
  return {
    approvals: approvals.length,
    byStatus,
    approvalRate: approved + denied === 0 ? null : Math.round((approved / (approved + denied)) * 1000) / 1000,
    waitP50Ms: percentile(waits, 50),
    waitP95Ms: percentile(waits, 95),
  }
}

/**
 * 成本估算（PRD M8-F7）：价格由用户提供，单位美元 / 百万 token。
 * 不内置猜测的牌价；未配置的模型返回 null，避免给出虚假的精确数字。
 * pricing 形态：{ "provider/model": { inputPerMillion, outputPerMillion }, "model": {...} }
 * 或数组：[{ provider, model, inputPerMillion, outputPerMillion }]
 */
export const normalizePricing = (pricing) => {
  const map = new Map()
  if (Array.isArray(pricing)) {
    for (const item of pricing) {
      if (!item || typeof item !== 'object') continue
      const input = Number(item.inputPerMillion)
      const output = Number(item.outputPerMillion)
      if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue
      const names = []
      if (typeof item.provider === 'string' && item.provider !== '' && typeof item.model === 'string' && item.model !== '') {
        names.push(`${item.provider}/${item.model}`)
      }
      if (typeof item.model === 'string' && item.model !== '') names.push(item.model)
      for (const name of names) map.set(name, { inputPerMillion: input, outputPerMillion: output })
    }
  } else if (pricing && typeof pricing === 'object') {
    for (const [name, item] of Object.entries(pricing)) {
      const input = Number(item?.inputPerMillion)
      const output = Number(item?.outputPerMillion)
      if (name === '' || !Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue
      map.set(name, { inputPerMillion: input, outputPerMillion: output })
    }
  }
  return map
}

export const estimateRunCostUsd = (run, pricing) => {
  const map = pricing instanceof Map ? pricing : normalizePricing(pricing)
  const provider = typeof run?.provider === 'string' ? run.provider : ''
  const model = typeof run?.model === 'string' ? run.model : ''
  const rate = map.get(`${provider}/${model}`) ?? map.get(model)
  if (rate === undefined) return null
  const input = Number(run.inputTokens) || 0
  const output = Number(run.outputTokens) || 0
  return Math.round(((input * rate.inputPerMillion + output * rate.outputPerMillion) / 1_000_000) * 1_000_000) / 1_000_000
}

export const costBreakdown = (runs = [], pricing) => {
  const map = pricing instanceof Map ? pricing : normalizePricing(pricing)
  const byModel = new Map()
  const byRule = new Map()
  let totalUsd = 0
  let pricedRuns = 0
  let unpricedRuns = 0
  for (const run of runs) {
    const cost = estimateRunCostUsd(run, map)
    if (cost === null) {
      unpricedRuns += 1
      continue
    }
    pricedRuns += 1
    totalUsd += cost
    const modelKey = `${run.provider ?? 'unknown'}/${run.model ?? 'unknown'}`
    const ruleKey = run.ruleId ?? 'unknown'
    for (const [bucket, key] of [[byModel, modelKey], [byRule, ruleKey]]) {
      const entry = bucket.get(key) ?? { key, runs: 0, costUsd: 0 }
      entry.runs += 1
      entry.costUsd = Math.round((entry.costUsd + cost) * 1_000_000) / 1_000_000
      bucket.set(key, entry)
    }
  }
  return {
    currency: 'USD',
    pricingConfigured: map.size > 0,
    pricedRuns,
    unpricedRuns,
    totalUsd: Math.round(totalUsd * 1_000_000) / 1_000_000,
    byModel: [...byModel.values()].sort((a, b) => b.costUsd - a.costUsd),
    byRule: [...byRule.values()].sort((a, b) => b.costUsd - a.costUsd),
  }
}
