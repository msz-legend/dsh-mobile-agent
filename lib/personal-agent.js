// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import { contentPackagesFromSetting, normalizeDeviceEvent, notificationContentPackages, PACKAGE_RE, SUPPORTED_EVENTS } from './personal-agent/event-envelope.js'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createEventSourceRegistry, createWebhookSource } from './personal-agent/event-sources.js'
import { createEventDebouncer } from './personal-agent/event-debounce.js'
import { createJobWorker } from './personal-agent/job-worker.js'
import { createCircuitBreaker } from './personal-agent/circuit-breaker.js'
import { aggregateRuns, costBreakdown, groupRuns, normalizePricing, summarizeApprovals, summarizeDecisions, summarizeEvents } from './personal-agent/metrics.js'
import { buildMemoryContext } from './personal-agent/memory-context.js'
import { buildOtlpPayload } from './personal-agent/trace-export.js'
import { createRuleEngine, explainRuleConditions } from './personal-agent/rule-engine.js'
import { sendWebhook as sendOutboundWebhook } from './personal-agent/outbound-webhook.js'
import { createRateLimiter } from './personal-agent/rate-limiter.js'
import { classifyActionRisk } from './personal-agent/policy-engine.js'
import { createRulesStore, validateRule } from './personal-agent/rules-store.js'
import { skillFromDemonstration } from './personal-agent/skill-bridge.js'
import { PHONE_TOOL_ACTIONS, validatePhoneControlAction } from './phone-control.js'

/** 规则引擎作为事件消费者的名字（与 event_deliveries.consumer 一致）。 */
export const RULE_ENGINE_CONSUMER = 'rule-engine'

/** 模型任务在 jobs 表里的类型。 */
export const AGENT_JOB_TYPE = 'agent-run'

/** 每小时最多做一次保留期清理，避免每条事件都跑删除语句。 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000
// 单次模型运行的最长时长，超时按 run-timeout 收尾并释放 worker。
const DEFAULT_RUN_TIMEOUT_MS = 5 * 60 * 1000
// 超过这个长度的模型输出落成文件，通知里只留摘要与路径（PRD M6-F8）。
export const ARTIFACT_THRESHOLD = 1000
// 长结果文件默认保留 30 天，避免 artifacts 目录无限增长。
export const ARTIFACT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

export async function pruneArtifacts({ artifactsDir, retentionMs = ARTIFACT_RETENTION_MS, now = Date.now }) {
  if (artifactsDir === undefined) return 0
  let names = []
  try {
    names = await readdir(artifactsDir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    const file = join(artifactsDir, name)
    try {
      const info = await stat(file)
      if (!info.isFile() || now() - info.mtimeMs <= retentionMs) continue
      await unlink(file)
      removed += 1
    } catch {
      // 单个文件失败不影响其它文件。
    }
  }
  return removed
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

// 技能步骤允许的原子能力：run_plan 会嵌套计划、拨号/短信是 C3，均由 normalizeSkillSteps 单独拒绝。
const SKILL_CAPABILITIES = new Set(Object.values(PHONE_TOOL_ACTIONS).filter((action) => action !== ''))

/**
 * 解析免打扰时间窗（PRD M9-F2）：支持 "HH:MM-HH:MM" 字符串或 {from,to}。
 * 非法值返回 null（视为不启用），from === to 视为全天还是关闭有歧义，按关闭处理。
 */
export function parseQuietHours(value) {
  if (value === null || value === undefined) return null
  let from
  let to
  if (typeof value === 'string') {
    const match = value.trim().match(/^([^-\s]+)\s*-\s*([^-\s]+)$/)
    if (match === null) return null
    from = match[1]
    to = match[2]
  } else if (typeof value === 'object') {
    from = value.from
    to = value.to
  } else {
    return null
  }
  if (typeof from !== 'string' || typeof to !== 'string') return null
  if (!HHMM.test(from) || !HHMM.test(to) || from === to) return null
  return { from, to }
}

/** 本地时区判断某一时刻是否落在免打扰窗口内；from > to 表示跨午夜。 */
export function inQuietHours(window, at = Date.now()) {
  if (window === null || window === undefined) return false
  const date = new Date(at)
  const minutes = date.getHours() * 60 + date.getMinutes()
  const toMinutes = (value) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
  const from = toMinutes(window.from)
  const to = toMinutes(window.to)
  return from <= to ? minutes >= from && minutes < to : minutes >= from || minutes < to
}

/**
 * 技能步骤：与计划步骤同一套能力校验，C3（拨号/短信）永久拒绝。
 * 技能只是可复用的步骤配方，执行时仍要过审批与授权。
 */
export function normalizeSkillSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 16) return { ok: false, error: 'invalid-skill-steps' }
  const normalized = []
  for (const step of steps) {
    if (step === null || typeof step !== 'object' || Array.isArray(step)) return { ok: false, error: 'invalid-skill-step' }
    const cap = typeof step.cap === 'string' ? step.cap.trim() : ''
    const checked = validatePhoneControlAction({ action: cap })
    if (!checked.ok) return { ok: false, error: `blocked-cap:${checked.error}` }
    if (cap === 'make_call' || cap === 'send_sms') return { ok: false, error: 'blocked-cap:standing-constraint' }
    if (cap === 'run_plan') return { ok: false, error: 'blocked-cap:nested-plan' }
    if (!SKILL_CAPABILITIES.has(cap)) return { ok: false, error: 'invalid-skill-cap' }
    normalized.push({ cap, args: step.args !== undefined && step.args !== null && typeof step.args === 'object' ? step.args : {} })
  }
  return { ok: true, steps: normalized }
}

/**
 * 长结果落文件：返回文件路径；短结果或未配置目录时返回 null。
 * runId 由本模块生成（run-<jobId>-<now>），只含安全字符，不会造成路径穿越。
 */
export async function persistAgentArtifact({ runId, output, artifactsDir }) {
  if (artifactsDir === undefined || typeof output !== 'string' || output.length <= ARTIFACT_THRESHOLD) return null
  const file = join(artifactsDir, `${runId}.md`)
  await mkdir(artifactsDir, { recursive: true })
  await writeFile(file, output, 'utf8')
  await pruneArtifacts({ artifactsDir })
  return file
}

/**
 * Personal Agent 入口。只暴露三件事：
 * - handle(eventFrame)：手机侧事件入口（control-plane 调用）
 * - listRules/upsertRule/removeRule：本机规则管理
 * - state()：SSE/调试用状态
 *
 * 传入 eventStore 时启用来持久化路径（里程碑 1）：
 * 事件先落库再触发规则，重复事件按投递状态去重，决策写库。
 * 不传时保持旧的内存行为，方便旧调用方与单测。
 */
export function createPersonalAgent({
  log = () => {},
  notify = async () => {},
  executePlan = async () => ({}),
  rulesFilePath,
  eventStore,
  agentRuntime = null,
  actionExecutor = null,
  webhookSecret = null,
  webhookRateLimit = null,
  workflowExecute = null,
  notifyPhone = async () => {},
  dailyTokenBudget = 200_000,
  dailyRunBudget = 500,
  rateLimitPerMinute = 60,
  artifactsDir = undefined,
  quietHours = null,
  mcpHub = null,
  skillSigningKey = null,
  resolveHost = null,
  automationGrants = null,
  connectorRegistry = null,
  modelPricing = null,
  alertThresholds = null,
  debounceWindowMs = 0,
  sourceId = 'local',
  extraHealth = null,
  now = Date.now,
} = {}) {
  const rulesStore = createRulesStore({ filePath: rulesFilePath, log })
  const pricing = normalizePricing(modelPricing)
  const thresholds = alertThresholds && typeof alertThresholds === 'object'
    ? {
        maxFailureRate: Number.isFinite(Number(alertThresholds.maxFailureRate)) && Number(alertThresholds.maxFailureRate) >= 0
          ? Number(alertThresholds.maxFailureRate)
          : null,
        maxQueueDepth: Number.isFinite(Number(alertThresholds.maxQueueDepth)) && Number(alertThresholds.maxQueueDepth) > 0
          ? Number(alertThresholds.maxQueueDepth)
          : null,
      }
    : null
  const debouncer = debounceWindowMs > 0 ? createEventDebouncer({ windowMs: debounceWindowMs, now }) : null
  const quietWindow = parseQuietHours(quietHours)
  if (quietHours !== null && quietWindow === null) log('personal-agent: invalid quietHours, ignored')
  // 技能 manifest 的可选 HMAC 签名：配置了密钥就必须验签，未配置时保持向后兼容。
  const signManifest = (manifest) => {
    if (typeof skillSigningKey !== 'string' || skillSigningKey === '') return manifest
    const body = JSON.stringify([manifest.manifestVersion, manifest.name, manifest.description, manifest.steps])
    return { ...manifest, signature: createHmac('sha256', skillSigningKey).update(body).digest('hex') }
  }
  const verifyManifest = (manifest) => {
    if (typeof skillSigningKey !== 'string' || skillSigningKey === '') return { ok: true }
    if (typeof manifest.signature !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.signature)) {
      return { ok: false, error: 'skill-manifest-unsigned' }
    }
    const body = JSON.stringify([manifest.manifestVersion, manifest.name, manifest.description, manifest.steps])
    const expected = createHmac('sha256', skillSigningKey).update(body).digest()
    const actual = Buffer.from(manifest.signature, 'hex')
    return actual.length === expected.length && timingSafeEqual(actual, expected)
      ? { ok: true }
      : { ok: false, error: 'invalid-skill-signature' }
  }

  /** 本地自然日零点，预算按天重置。 */
  const dayStart = (ts) => {
    const date = new Date(ts)
    date.setHours(0, 0, 0, 0)
    return date.getTime()
  }

  // 紧急停止开关持久化在事件库：重启后仍然生效，一直停到人工恢复。
  let killSwitch = eventStore?.getSetting?.('kill_switch') === '1'

  const setKillSwitch = (enabled) => {
    killSwitch = enabled === true
    eventStore?.setSetting?.('kill_switch', killSwitch ? '1' : '0')
    // 停机开关是安全相关操作，写进审计链，事后可以核对是谁在什么时候切换的。
    eventStore?.appendAudit?.({
      actor: 'local-admin',
      action: 'kill-switch',
      decision: killSwitch ? 'enabled' : 'disabled',
    })
    // 停机时中止正在执行的任务，而不只是拦住后续入队。
    if (killSwitch) worker?.abortAll()
    return { ok: true, enabled: killSwitch }
  }

  // 通知正文白名单（动态配置）：settings 表为准，缺省回退模块默认值。
  // 这里只是 PC 侧第二道过滤的判定数据；真正的采集开关在手机端，由授权卡 + update_config 帧驱动。
  const CONTENT_PACKAGES_KEY = 'notification_content_packages'
  const PROTECTED_CONTENT_PACKAGES = new Set(['com.dsh.mobilebridge'])

  const activeContentPackages = () => {
    const fromSetting = contentPackagesFromSetting(eventStore?.getSetting?.(CONTENT_PACKAGES_KEY))
    return fromSetting ?? new Set(notificationContentPackages())
  }

  /**
   * 应用新的通知正文白名单（授权通过后由路由调用）：
   * 校验包名形状、去重排序、强制保留保底包，写 settings 并写审计哈希链。
   */
  const applyContentPackages = ({ packages, actor = 'local-admin' } = {}) => {
    if (!Array.isArray(packages) || packages.length === 0 || packages.length > 64) {
      return { ok: false, code: 'invalid-content-packages' }
    }
    const next = new Set(PROTECTED_CONTENT_PACKAGES)
    for (const item of packages) {
      if (typeof item !== 'string' || !PACKAGE_RE.test(item) || item.length > 180) {
        return { ok: false, code: 'invalid-package-name', package: item }
      }
      next.add(item)
    }
    const before = activeContentPackages()
    const added = [...next].filter((item) => !before.has(item)).sort()
    const removed = [...before].filter((item) => !next.has(item)).sort()
    eventStore?.setSetting?.(CONTENT_PACKAGES_KEY, JSON.stringify([...next].sort()))
    eventStore?.appendAudit?.({
      actor,
      action: 'update-content-packages',
      decision: 'allowed',
      detail: { added, removed, packages: [...next].sort() },
    })
    return { ok: true, packages: [...next].sort(), added, removed }
  }

  const listContentPackages = () => {
    const fromSetting = contentPackagesFromSetting(eventStore?.getSetting?.(CONTENT_PACKAGES_KEY))
    return {
      packages: [...(fromSetting ?? new Set(notificationContentPackages()))].sort(),
      source: fromSetting === null ? 'default' : 'settings',
    }
  }

  const budgetUsage = ({ excludeJobId = null } = {}) => {
    const usage = eventStore?.usageSince?.(dayStart(now())) ?? { runs: 0, inputTokens: 0, outputTokens: 0 }
    // 在途任务也占额度：已排队/运行中的任务尚未写 Run Ledger，不占的话一次事件风暴能无限超额入队。
    // 正在执行的这条任务不算“在途预留”，否则它会在预算边界上把自己拦下。
    const reserved = eventStore?.countActiveJobs?.({ jobType: 'agent-run', since: dayStart(now()), excludeId: excludeJobId }) ?? 0
    const runs = usage.runs + reserved
    const totalTokens = usage.inputTokens + usage.outputTokens
    return {
      ...usage,
      runs,
      totalTokens,
      dailyTokenBudget,
      dailyRunBudget,
      exceeded: runs >= dailyRunBudget || totalTokens >= dailyTokenBudget,
    }
  }

  /** 预算告警：同一天最多推一次，避免每个被拦下的事件都刷通知。 */
  const maybeAlertBudget = async () => {
    const key = 'budget_alert_at'
    const last = Number(eventStore?.getSetting?.(key) ?? 0)
    if (Number.isFinite(last) && last > 0 && now() - last < 24 * 60 * 60 * 1000) return
    try {
      eventStore?.setSetting?.(key, String(now()))
    } catch (error) {
      log(`personal-agent: budget alert state failed: ${error?.message ?? error}`)
    }
    try {
      await notify({ type: 'personal-agent', outcome: 'budget-exceeded' })
    } catch (error) {
      log(`personal-agent: budget alert notify failed: ${error?.message ?? error}`)
    }
    try {
      await notifyPhone?.({ title: '个人智能体', body: '今日模型预算已用完，自动化任务暂停' })
    } catch (error) {
      log(`personal-agent: budget alert phone notify failed: ${error?.message ?? error}`)
    }
  }

  /**
   * 指标超阈值告警（PRD M8-F4）：按告警键每天最多推一次，未配置阈值则不启用。
   */
  const maybeAlertThreshold = async ({ key, message }) => {
    const settingKey = `alert:${key}`
    const last = Number(eventStore?.getSetting?.(settingKey) ?? 0)
    if (Number.isFinite(last) && last > 0 && now() - last < 24 * 60 * 60 * 1000) return
    try {
      eventStore?.setSetting?.(settingKey, String(now()))
    } catch (error) {
      log(`personal-agent: threshold alert state failed: ${error?.message ?? error}`)
    }
    try {
      await notify({ type: 'personal-agent', outcome: 'threshold-alert', key, text: message })
    } catch (error) {
      log(`personal-agent: threshold alert notify failed: ${error?.message ?? error}`)
    }
  }

  const checkMetricAlerts = async () => {
    if (thresholds === null || eventStore === undefined) return
    const metrics = aggregateRuns(eventStore.listRuns({ limit: 500 }))
    const queued = eventStore.countActiveJobs?.({ jobType: AGENT_JOB_TYPE }) ?? 0
    if (thresholds.maxFailureRate !== null && metrics.successRate !== null &&
        (1 - metrics.successRate) >= thresholds.maxFailureRate && metrics.failed > 0) {
      await maybeAlertThreshold({
        key: 'failure-rate',
        message: `任务失败率达到 ${Math.round((1 - metrics.successRate) * 100)}%，超过阈值 ${Math.round(thresholds.maxFailureRate * 100)}%`,
      })
    }
    if (thresholds.maxQueueDepth !== null && queued >= thresholds.maxQueueDepth) {
      await maybeAlertThreshold({
        key: 'queue-depth',
        message: `待处理任务 ${queued} 个，超过阈值 ${thresholds.maxQueueDepth}`,
      })
    }
  }

  /**
   * 规则侧只入队：模型调用慢且可能失败，不能阻塞事件处理，
   * 任务落库后由 worker 重试，重启也不丢。
   */
  // 规则级熔断：连续失败后暂停该规则的模型任务，冷却后只放行一次试探。
  const breaker = eventStore === undefined
    ? undefined
    : createCircuitBreaker({ store: eventStore, now })

  const enqueueAgent = async ({ rule, env, prompt }) => {
    if (eventStore === undefined) return { queued: false, error: 'no-event-store' }
    if (killSwitch) return { queued: false, reason: 'kill-switch' }
    if (budgetUsage().exceeded) {
      await maybeAlertBudget()
      return { queued: false, reason: 'budget-exceeded' }
    }
    // 熔断中的规则不再入队，冷却结束后自动半开。
    if (breaker !== undefined && breaker.isOpen(rule.id)) {
      return { queued: false, reason: 'circuit-open' }
    }
    return eventStore.enqueueJob({
      jobType: AGENT_JOB_TYPE,
      payload: {
        ruleId: rule.id,
        sourceId: env.sourceId,
        eventId: env.eventId,
        event: env.event,
        eventPayload: env.payload,
        prompt,
        systemPrompt: rule.action?.systemPrompt,
        maxTokens: rule.action?.maxTokens,
        maxSteps: rule.action?.maxSteps,
        model: rule.action?.model,
        outputSchema: rule.action?.outputSchema,
        tools: Array.isArray(rule.action?.tools) ? rule.action.tools : [],
        traceId: env.traceId,
      },
      maxAttempts: 3,
    })
  }

  // 冷却时间跨重启保留：重复事件不会因为进程重启而再次触发自动化。
  const cooldownStore = eventStore === undefined
    ? null
    : {
        get: (key) => {
          const value = Number(eventStore.getSetting(`cooldown:${key}`))
          return Number.isFinite(value) ? value : 0
        },
        set: (key, at) => eventStore.setSetting(`cooldown:${key}`, String(at)),
      }

  // 全局令牌桶：capacity 为每分钟可触发次数，按规则分桶。
  const rateLimiter = rateLimitPerMinute > 0
    ? createRateLimiter({ capacity: rateLimitPerMinute, refillPerMs: 60_000 / rateLimitPerMinute, now })
    : null

  const engine = createRuleEngine({
    rulesStore,
    log,
    notify,
    executePlan,
    enqueueAgent,
    recordMemory: async ({ rule, text }) => {
      if (eventStore === undefined) return { saved: false }
      const episodeId = eventStore.addEpisode({ summary: text, source: `rule:${rule.id}` })
      return { saved: true, episodeId }
    },
    // 出站 webhook 默认无 DNS 解析器时只校验字面量地址；生产由 index.js 注入真实解析器防 DNS 重绑定。
    sendWebhook: async ({ rule, body, idempotencyKey }) =>
      sendOutboundWebhook({
        url: rule.action.url,
        body,
        idempotencyKey,
        ...(typeof resolveHost === 'function' ? { resolveHost } : {}),
      }),
    // 技能步骤来自本地库；未验证的配方不会被执行。
    resolveSkill: async (id) => {
      // 停用的技能对规则动作与模型工具都视为不存在，重新启用即恢复。
      const skill = eventStore === undefined ? null : eventStore.getSkill(id)
      return skill === null || skill.enabled === false ? null : skill
    },
    // 确定性工作流的动作出口（PRD M4-F8）：phone 原子动作经 executePlan 单步
    // 自动化路径（C2/C3 复核 + 审批 fail-closed，与执行器底层同源），
    // notify 由门面直接投递；其余动作名拒绝。
    workflowExecute:
      typeof workflowExecute === 'function'
        ? workflowExecute
        : async ({ action, args, rule, event }) => {
            if (action === 'notify') {
              await notify({ title: `工作流（${rule?.id ?? 'workflow'}）`, message: JSON.stringify(args).slice(0, 500) })
              return { ok: true, action: 'notify' }
            }
            const checked = validatePhoneControlAction({ action })
            if (!checked.ok) throw Object.assign(new Error(checked.error), { code: checked.error })
            if (action === 'make_call' || action === 'send_sms') {
              throw Object.assign(new Error('standing-constraint'), { code: 'standing-constraint' })
            }
            return executePlan({
              instructions: [{ cap: action, args }],
              source: 'personal-agent',
              ruleId: rule?.id,
              event,
              automation: true,
            })
          },
    isPaused: () => killSwitch,
    rateLimiter,
    cooldownStore,
    now,
    sourceId,
  })

  /** worker 的任务处理器：跑单轮模型任务，结果回投桌面与手机。 */
  const runAgentJob = async (job, { signal } = {}) => {
    const payload = job.payload ?? {}
    // 入队后可能被人工停机或预算耗尽，执行前再查一次。
    if (killSwitch) throw Object.assign(new Error('kill switch is on'), { code: 'kill-switch' })
    if (budgetUsage({ excludeJobId: job.id }).exceeded) {
      await maybeAlertBudget()
      throw Object.assign(new Error('daily budget exceeded'), { code: 'budget-exceeded' })
    }
    const runId = `run-${job.id}-${now()}`
    const tools = Array.isArray(payload.tools) ? payload.tools : []
    const grant = tools.length === 0
      ? null
      : {
          grantId: `grant-${payload.ruleId}-${job.id}`,
          ruleId: payload.ruleId,
          triggerSource: payload.sourceId ?? 'local',
          user: 'local-user',
          allowedActions: tools,
          // 授权随本次运行的有效期收敛：超过运行时长上限后失效，fail-closed。
          expiresAt: now() + DEFAULT_RUN_TIMEOUT_MS,
        }
    // 记忆注入：资料 + 与任务提示相关的近期 Episode，作为数据块随上下文传入（不是指令）。
    const memory = buildMemoryContext(eventStore, payload.prompt)
    // 设备上下文：各状态事件的最新快照，同样只是数据，不是指令。
    const device = eventStore === undefined
      ? undefined
      : eventStore.latestEvents(['screen_state', 'foreground_app', 'battery_state', 'connectivity_state'])
    let result
    try {
      result = await agentRuntime.run({
        runId,
        prompt: payload.prompt,
        systemPrompt: typeof payload.systemPrompt === 'string' ? payload.systemPrompt : undefined,
        context: { event: payload.event, payload: payload.eventPayload, sourceId: payload.sourceId, memory, device },
        budget: { maxTokens: payload.maxTokens },
        selection: payload.model,
        outputSchema: payload.outputSchema ?? null,
        ruleId: payload.ruleId,
        eventSourceId: payload.sourceId,
        eventId: payload.eventId,
        traceId: payload.traceId ?? runId,
        tools,
        grant,
        executor: actionExecutor,
        // payload 经过 JSON 存储，缺省字段会变成 null；必须转回 undefined 才能吃到运行时默认值。
        maxToolSteps: Number.isFinite(payload.maxSteps) ? payload.maxSteps : undefined,
        signal,
        timeoutMs: DEFAULT_RUN_TIMEOUT_MS,
      })
      if (breaker !== undefined && typeof payload.ruleId === 'string') breaker.recordSuccess(payload.ruleId)
    } catch (error) {
      // 停机与预算耗尽不是规则自身的失败，不计入熔断。
      if (
        breaker !== undefined &&
        typeof payload.ruleId === 'string' &&
        error?.code !== 'kill-switch' &&
        error?.code !== 'budget-exceeded'
      ) {
        const outcome = breaker.recordFailure(payload.ruleId)
        if (outcome.tripped) {
          log(`personal-agent: circuit breaker tripped for rule ${payload.ruleId} (${outcome.count} failures)`)
          try {
            await notify({ type: 'personal-agent', outcome: 'circuit-breaker', ruleId: payload.ruleId })
          } catch (notifyError) {
            log(`personal-agent: breaker notify failed: ${notifyError?.message ?? notifyError}`)
          }
        }
      }
      throw error
    }
    const text = result.output
    // 长结果落文件，通知只带摘要与路径，避免把整段正文塞进推送（PRD M6-F8）。
    let artifactPath = null
    try {
      artifactPath = await persistAgentArtifact({ runId, output: text, artifactsDir })
    } catch (error) {
      log(`personal-agent: artifact write failed: ${error?.message ?? error}`)
    }
    const summary = artifactPath === null ? text : `${text.slice(0, 200)}…（完整结果见文件）`
    // 运行成功即提炼一条可追溯的 Episode：只记元数据，不复制输出正文，避免记忆成为第二条数据泄漏面。
    if (eventStore !== undefined) {
      try {
        eventStore.addEpisode({
          summary: `任务完成：规则 ${payload.ruleId ?? '未知'}，运行 ${runId}`,
          detail: { runId, ruleId: payload.ruleId ?? null, sourceId: payload.sourceId ?? null, event: payload.event ?? null, traceId: payload.traceId ?? runId },
          source: 'run',
        })
      } catch (error) {
        log(`personal-agent: episode record failed: ${error?.message ?? error}`)
      }
    }
    // 结果先进 Inbox 再推送：客户端不在线时结果也有持久落点。
    if (eventStore !== undefined) {
      try {
        eventStore.addInboxItem({
          kind: 'result',
          ruleId: payload.ruleId ?? null,
          runId,
          title: `任务完成：${payload.ruleId ?? '未知规则'}`,
          body: summary,
        })
      } catch (error) {
        log(`personal-agent: inbox record failed: ${error?.message ?? error}`)
      }
    }
    try {
      await notify({
        type: 'personal-agent',
        outcome: 'agent-result',
        ruleId: payload.ruleId,
        runId,
        text: summary.slice(0, 500),
        artifact: artifactPath ?? undefined,
      })
    } catch (error) {
      log(`personal-agent: result notify failed: ${error?.message ?? error}`)
    }
    // 免打扰只静音结果推送；桌面与 Inbox 照常落点，死信告警不受影响。
    if (inQuietHours(quietWindow, now())) {
      log('personal-agent: quiet hours active, phone result suppressed')
    } else {
      try {
        await notifyPhone({
          title: '个人智能体',
          body: artifactPath === null ? text.slice(0, 200) : `${text.slice(0, 100)}… 完整结果：${artifactPath}`,
        })
      } catch (error) {
        log(`personal-agent: phone notify failed: ${error?.message ?? error}`)
      }
    }
    return { runId, outputTokens: result.usage?.outputTokens ?? 0 }
  }

  const worker =
    eventStore !== undefined && agentRuntime !== null
      ? createJobWorker({
          eventStore,
          handlers: { [AGENT_JOB_TYPE]: runAgentJob },
          // 死信是唯一需要人介入的终态：桌面与手机各推一次，避免任务悄悄消失。
          onDead: async ({ job, errorCode }) => {
            const message = `任务 ${job.id} 已进入死信：${errorCode ?? 'unknown'}`
            try {
              eventStore.addInboxItem({
                kind: 'failure',
                ruleId: job.payload?.ruleId ?? null,
                runId: job.payload?.runId ?? null,
                title: `任务失败：${job.payload?.ruleId ?? '未知规则'}`,
                body: message,
                priority: 1,
              })
            } catch (error) {
              log(`personal-agent: dead-letter inbox failed: ${error?.message ?? error}`)
            }
            try {
              await notify({ type: 'personal-agent', outcome: 'job-dead', jobId: job.id, errorCode })
            } catch (error) {
              log(`personal-agent: dead-letter notify failed: ${error?.message ?? error}`)
            }
            try {
              await notifyPhone?.({ title: '个人智能体', body: message })
            } catch (error) {
              log(`personal-agent: dead-letter phone notify failed: ${error?.message ?? error}`)
            }
          },
          // kill switch 打开后 worker 不再认领新任务，队列原样保留。
          isPaused: () => killSwitch,
          log,
        })
      : null
  let lastPruneAt = 0

  const maybePrune = () => {
    if (eventStore === undefined) return
    if (now() - lastPruneAt < PRUNE_INTERVAL_MS) return
    lastPruneAt = now()
    try {
      eventStore.prune()
      // 冷却键最长 24 小时，过期的键按写入值清理。
      for (const setting of eventStore.listSettings()) {
        if (!setting.key.startsWith('cooldown:')) continue
        if (now() - Number(setting.value) > 24 * 60 * 60 * 1000) eventStore.deleteSetting(setting.key)
      }
    } catch (error) {
      log(`personal-agent: prune failed: ${error?.message ?? error}`)
    }
  }

  // 决策落库按隐私级别最小化：content/sensitive 事件不把正文类字段写进库，
  // 只保留规则、结果、原因与能力名，避免通知正文在 decisions 表里留痕。
  const REDACTED_DECISION_FIELDS = ['title', 'body', 'textPreview', 'promptPreview']
  const recordDecisions = async (env, decisions) => {
    if (eventStore === undefined) return
    const redact = env.privacyClass !== undefined && env.privacyClass !== 'metadata'
    // 规则快照一次取全，避免每条决策都读盘（PRD M7-F2：决策 detail 附条件 explain）。
    let rulesById = null
    for (const decision of decisions) {
      const { ruleId, outcome, reason, ...detail } = decision
      if (redact) {
        for (const field of REDACTED_DECISION_FIELDS) delete detail[field]
        if (Array.isArray(detail.steps)) detail.steps = detail.steps.map((step) => ({ cap: step?.cap }))
        detail.redacted = true
      }
      // 决策可解释性：命中与否的条件逐项结论随决策落库，
      // 供「为什么触发/为什么没触发」排查；解释只含条件判定，不含正文。
      try {
        if (rulesById === null) {
          rulesById = new Map((await rulesStore.list()).map((rule) => [rule.id, rule]))
        }
        const rule = rulesById.get(ruleId)
        if (rule !== undefined) {
          const screen = env.event === 'screen_state' ? env.payload.state : undefined
          detail.explain = explainRuleConditions(rule, env, screen ?? 'unknown', now)
        }
      } catch (error) {
        log(`personal-agent: explain decision failed: ${error?.message ?? error}`)
      }
      try {
        eventStore.recordDecision({
          ruleId,
          sourceId: env.sourceId,
          eventId: env.eventId,
          outcome,
          reason,
          detail,
        })
      } catch (error) {
        log(`personal-agent: record decision failed: ${error?.message ?? error}`)
      }
    }
  }

  // 管理面改动规则也要留审计：审计失败只记日志，不影响操作本身。
  const auditAdmin = (action, { ruleId = null, detail = undefined } = {}) => {
    if (eventStore === undefined) return
    try {
      eventStore.appendAudit({ actor: 'local-admin', action, decision: 'allowed', ruleId, detail })
    } catch (error) {
      log(`personal-agent: audit ${action} failed: ${error?.message ?? error}`)
    }
  }

  /**
   * 持久化路径下的处理顺序是刻意的：
   * 1. 归一化信封（无效事件直接丢弃，不落库）
   * 2. 落库（幂等）
   * 3. 已处理完的重复事件只回 ACK，不再执行（at-least-once + 去重 = 不重复执行）
   * 4. 触发规则
   * 5. 成功才把投递标 done；失败标 retrying，手机重发时会重新处理
   */
  const processEnvelope = async (env) => {
    const stored = eventStore.appendEvent(env, { consumers: [RULE_ENGINE_CONSUMER] })
    if (!stored.accepted) throw new Error(`event-store rejected event: ${stored.error}`)
    maybePrune()

    const delivery = eventStore.getDelivery(env.sourceId, env.eventId, RULE_ENGINE_CONSUMER)
    if (delivery?.status === 'done') {
      return { accepted: true, duplicate: true, event: env, decisions: [], stored }
    }

    try {
      const result = await engine.handleEnvelope(env)
      await recordDecisions(env, result.decisions ?? [])
      eventStore.completeDelivery(env.sourceId, env.eventId, RULE_ENGINE_CONSUMER)
      await checkMetricAlerts()
      return { ...result, duplicate: stored.duplicate, stored }
    } catch (error) {
      eventStore.failDelivery(env.sourceId, env.eventId, RULE_ENGINE_CONSUMER, error?.message ?? String(error))
      throw error
    }
  }

  const handle = async (rawEvent) => {
    if (eventStore === undefined) return engine.handle(rawEvent)
    const env = normalizeDeviceEvent(rawEvent, { now: now(), sourceId, contentPackages: eventStore === undefined ? undefined : activeContentPackages() })
    if (env === null) return { accepted: false, decisions: [] }
    if (debouncer !== null) {
      const gate = debouncer.take(env)
      if (gate.suppressed) {
        return { accepted: true, suppressed: true, debounceCount: gate.count, event: env, decisions: [] }
      }
    }
    return processEnvelope(env)
  }

  /**
   * 调度触发入口：合成与设备事件同构的 v2 信封，走同一条持久化、幂等与决策记录路径，
   * 这样定时规则的每次触发都能在事件库和决策账本里追溯，而不是绕过存储直接调规则引擎。
   */
  const handleScheduledEnvelope = async ({ ts, dedupeKey, payload } = {}) => {
    const at = Number.isFinite(ts) ? ts : now()
    const ruleId = typeof payload?.ruleId === 'string' ? payload.ruleId : 'unknown'
    const env = {
      schemaVersion: 2,
      sourceId: 'scheduler',
      eventId: `schedule-${ruleId}-${at}`,
      event: 'schedule',
      occurredAt: new Date(at).toISOString(),
      receivedAt: new Date(now()).toISOString(),
      privacyClass: 'metadata',
      dedupeKey: dedupeKey ?? `schedule|${ruleId}|${at}`,
      payload: { ruleId, scheduledAt: at },
    }
    if (eventStore === undefined) return engine.handleEnvelope(env)
    return processEnvelope(env)
  }

  /**
   * 外部连接器的通用投递口：统一成 webhook 事件，具体类型放 payload.kind，
   * 与 webhook 连接器共享同一条持久化、幂等、规则与授权路径。
   */
  const ingestExternal = async (input = {}) => {
    if (eventStore === undefined) return { accepted: false, reason: 'no-event-store' }
    const eventId = typeof input.eventId === 'string' ? input.eventId.trim().slice(0, 160) : ''
    if (eventId === '') return { accepted: false, reason: 'event-id-required' }
    const sourceId = typeof input.sourceId === 'string' && input.sourceId !== '' ? input.sourceId.slice(0, 80) : 'external'
    const kind = typeof input.kind === 'string' && input.kind !== '' ? input.kind.slice(0, 80) : 'external'
    const at = Number.isFinite(input.occurredAt) ? Math.floor(input.occurredAt) : now()
    const privacyClass = ['metadata', 'content', 'sensitive'].includes(input.privacyClass)
      ? input.privacyClass
      : 'content'
    const payload = { kind }
    for (const [key, value] of Object.entries(input.payload ?? {})) {
      if (key === 'kind' || key.length === 0 || key.length > 80) continue
      if (privacyClass === 'sensitive' && (key === 'title' || key === 'text')) continue
      if (typeof value === 'string') payload[key] = value.slice(0, 1000)
      else if (typeof value === 'boolean') payload[key] = value
      else if (typeof value === 'number' && Number.isFinite(value)) payload[key] = value
    }
    const env = {
      schemaVersion: 2,
      sourceId,
      eventId,
      event: 'webhook',
      occurredAt: new Date(at).toISOString(),
      receivedAt: new Date(now()).toISOString(),
      privacyClass,
      dedupeKey: `external|${sourceId}|${eventId}`,
      payload,
    }
    try {
      return { ok: true, ...(await processEnvelope(env)) }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) }
    }
  }

  // Webhook 连接器：验真（含令牌桶限流）→ 归一化 → 与手机事件走同一条持久化/规则/授权管道。
  const webhookSource = createWebhookSource({
    id: 'webhook',
    secret: webhookSecret,
    now,
    ...(typeof webhookRateLimit === 'object' && webhookRateLimit !== null ? webhookRateLimit : {}),
  })
  const sourceRegistry = createEventSourceRegistry().register(webhookSource)
  const listEventSources = () => sourceRegistry.list().map((item) => ({
    ...item,
    enabled: item.kind !== 'webhook' || (typeof webhookSecret === 'string' && webhookSecret !== ''),
  }))
  const receiveWebhook = async (raw, headers = {}) => {
    if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
    const verdict = webhookSource.verify(raw, headers)
    if (!verdict.ok) return verdict
    let env
    try {
      env = webhookSource.normalize(raw)
    } catch (error) {
      return { ok: false, error: error?.code ?? 'invalid-webhook' }
    }
    try {
      return { ok: true, ...(await processEnvelope(env)) }
    } catch (error) {
      return { ok: false, error: error?.message ?? String(error) }
    }
  }

  // 技能保存的唯一入口：路由、manifest 导入都走这里，保证同样的校验。
  const saveSkillInput = (input = {}) => {
    if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
    const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : ''
    if (name === '') return { ok: false, error: 'invalid-skill-name' }
    const normalized = normalizeSkillSteps(input.steps)
    if (normalized.ok !== true) return normalized
    const description = typeof input.description === 'string' ? input.description.slice(0, 500) : ''
    // 适用事件与页面指纹是声明式元数据：只用于展示与匹配提示，不能改变执行时的授权。
    const appliesToRaw = input.appliesTo ?? []
    if (!Array.isArray(appliesToRaw)) return { ok: false, error: 'invalid-skill-applies-to' }
    const appliesTo = [...new Set(appliesToRaw.map((item) => String(item).trim()))].filter((item) => item !== '')
    if (appliesTo.length > 10 || appliesTo.some((item) => !SUPPORTED_EVENTS.has(item))) {
      return { ok: false, error: 'invalid-skill-applies-to' }
    }
    const pageFingerprint = input.pageFingerprint === undefined || input.pageFingerprint === null
      ? null
      : typeof input.pageFingerprint === 'string' && input.pageFingerprint.length <= 200
        ? input.pageFingerprint
        : undefined
    if (pageFingerprint === undefined) return { ok: false, error: 'invalid-skill-page-fingerprint' }
    return eventStore.saveSkill({ name, description, steps: normalized.steps, appliesTo, pageFingerprint })
  }

  // 取消任务：先落库取消，再中止运行中的处理器，避免失败路径把任务重新排队。
  const cancelJobById = (id) => {
    const stored = eventStore === undefined ? { status: 'not-persisted' } : eventStore.cancelJob(id)
    const aborted = worker?.abortJob(id) === true
    if (eventStore !== undefined && (stored.status === 'cancelled' || aborted)) {
      try {
        eventStore.appendAudit({
          actor: 'local-admin',
          action: 'cancel-job',
          decision: 'allowed',
          detail: { jobId: id, aborted },
        })
      } catch (error) {
        log(`personal-agent: cancel job audit failed: ${error?.message ?? error}`)
      }
    }
    return { ok: aborted || stored.status === 'cancelled', aborted, status: stored.status }
  }

  return {
    rulesStore,
    engine,
    worker,
    handle,
    // 运行时扩展点：自定义动作注册与查询（内置动作也在列表里）。
    registerAction: (name, handler) => engine.registerAction(name, handler),
    listActions: () => engine.listActions(),
    handleScheduledEnvelope,
    receiveWebhook,
    ingestExternal,
    listRules: () => rulesStore.list(),
    // 同步视图：规则已由 list/引擎加载时返回内存快照；未加载时为空数组。
    // 手机端状态快照（buildMobileState）是同步函数，用它取当前规则。
    listRulesSync: () => rulesStore.peek(),
    upsertRule: async (rule) => {
      const result = await rulesStore.upsert(rule)
      if (result.ok && eventStore !== undefined) eventStore.appendRuleRevision(result.rule)
      if (result.ok) auditAdmin('rule-upsert', { ruleId: result.rule.id, detail: { version: result.rule.version } })
      return result
    },
    removeRule: async (id) => {
      const removed = await rulesStore.remove(id)
      if (removed > 0) {
        automationGrants?.revokeForRule?.(id)
        auditAdmin('rule-remove', { ruleId: id })
      }
      return removed
    },
    exportRules: () => rulesStore.list(),
    // 全量校验通过后才逐条写入：任何一条非法都不落盘，避免半套规则。
    importRules: async (rules) => {
      if (!Array.isArray(rules) || rules.length === 0 || rules.length > 200) return { ok: false, error: 'invalid-rules' }
      const validated = []
      for (const rule of rules) {
        const checked = validateRule(rule)
        if (!checked.ok) return { ok: false, error: checked.error, ruleId: typeof rule?.id === 'string' ? rule.id : null }
        validated.push(checked.rule)
      }
      for (const rule of validated) {
        const result = await rulesStore.upsert(rule)
        if (result.ok && eventStore !== undefined) eventStore.appendRuleRevision(result.rule)
      }
      auditAdmin('rules-import', { detail: { count: validated.length } })
      return { ok: true, imported: validated.length }
    },
    // 规则试算：只判定会不会命中，不执行、不落状态。
    previewRule: async (rule, event) => {
      const validation = validateRule(rule)
      if (!validation.ok) return { ok: false, error: validation.error }
      return { ok: true, ...(await engine.preview(validation.rule ?? rule, event)) }
    },
    // 规则校验：编辑器在保存前确认输入合法，返回规范化后的规则。
    validateRuleInput: (rule) => {
      const validation = validateRule(rule)
      if (!validation.ok) return { ok: false, error: validation.error }
      return { ok: true, rule: validation.rule ?? rule }
    },
    setRuleEnabled: async (ruleId, enabled) => {
      const rules = await rulesStore.list()
      const rule = rules.find((item) => item.id === ruleId)
      if (rule === undefined) return { ok: false, error: 'rule-not-found' }
      const result = await rulesStore.upsert({ ...rule, enabled: enabled === true })
      if (result.ok && eventStore !== undefined) eventStore.appendRuleRevision(result.rule)
      if (result.ok) {
        if (enabled !== true) automationGrants?.revokeForRule?.(ruleId)
        auditAdmin('rule-toggle', { ruleId, detail: { enabled: enabled === true } })
      }
      return result
    },
    listAutomationGrants: (options) => automationGrants?.list?.(options) ?? [],
    revokeAutomationGrant: (id) => automationGrants?.revoke?.(id) === true,
    revokeAutomationGrantsForRule: (ruleId) => automationGrants?.revokeForRule?.(ruleId) ?? 0,
    listConnectors: () => connectorRegistry?.list?.() ?? [],
    setConnectorStatus: (id, status) => connectorRegistry?.setStatus?.(id, status) ?? false,
    listRuleRevisions: (ruleId, options) => (eventStore === undefined ? [] : eventStore.listRuleRevisions(ruleId, options)),
    rollbackRule: async (ruleId, version) => {
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const revision = eventStore.getRuleRevision(ruleId, version)
      if (revision === null) return { ok: false, error: 'revision-not-found' }
      const result = await rulesStore.upsert(revision.rule)
      if (result.ok) eventStore.appendRuleRevision(result.rule)
      if (result.ok) auditAdmin('rule-rollback', { ruleId, detail: { version } })
      return result
    },
    setMemory: (input) => (eventStore === undefined ? { ok: false, error: 'no-event-store' } : eventStore.setMemory(input)),
    getMemory: (key) => (eventStore === undefined ? null : eventStore.getMemory(key)),
    listMemories: (options) => (eventStore === undefined ? [] : eventStore.listMemories(options)),
    listMemoryChanges: (options) => (eventStore === undefined ? [] : eventStore.listMemoryChanges(options)),
    deleteEpisode: (id) => (eventStore === undefined ? false : eventStore.deleteEpisode(id)),
    listDecisions: (options) => (eventStore === undefined ? [] : eventStore.listDecisions(options)),
    listEvents: (options) => (eventStore === undefined ? [] : eventStore.listEvents(options)),
    // 历史事件回放（只读试算）：重建已存事件并对每条启用规则做 preview，不写状态、不发通知。
    replayEvent: async ({ sourceId, eventId } = {}) => {
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const stored = eventStore.getEvent(sourceId, eventId)
      if (stored === null) return { ok: false, error: 'event-not-found' }
      const rules = await rulesStore.listEnabled()
      const previews = []
      for (const rule of rules) {
        const preview = await engine.preview(rule, { event: stored.type, payload: stored.payload })
        previews.push({ ruleId: rule.id, ...preview })
      }
      return {
        ok: true,
        event: { sourceId: stored.sourceId, eventId: stored.eventId, type: stored.type, receivedAt: stored.receivedAt },
        previews,
      }
    },
    // 批量回放（PRD M8 回放评估）：对历史事件批量做只读试算，输出每条规则的
    // 命中/未命中统计，用于调整规则前先看「这条规则会打到多少历史事件」。
    replayEvents: async ({ since = 0, type = null, limit = 100 } = {}) => {
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const events = eventStore.listEvents({ since, type, limit })
      const rules = await rulesStore.listEnabled()
      const byRule = new Map(rules.map((rule) => [rule.id, { ruleId: rule.id, evaluated: 0, hits: 0 }]))
      const matchedEvents = []
      for (const stored of events) {
        const hitRules = []
        for (const rule of rules) {
          const stat = byRule.get(rule.id)
          let matched = false
          try {
            const preview = await engine.preview(rule, { event: stored.type, payload: stored.payload })
            matched = preview?.matched === true
          } catch {
            matched = false
          }
          stat.evaluated += 1
          if (matched) {
            stat.hits += 1
            hitRules.push(rule.id)
          }
        }
        if (hitRules.length > 0) matchedEvents.push({ sourceId: stored.sourceId, eventId: stored.eventId, rules: hitRules })
      }
      return { ok: true, total: events.length, byRule: [...byRule.values()], matchedEvents }
    },
    exportMemory: () => (eventStore === undefined ? null : eventStore.exportMemory()),
    clearMemory: () => (eventStore === undefined ? { ok: false, error: 'memory-unavailable' } : eventStore.clearMemory()),
    deleteMemory: (key) => (eventStore === undefined ? false : eventStore.deleteMemory(key)),
    addEpisode: (input) => (eventStore === undefined ? { ok: false, error: 'no-event-store' } : eventStore.addEpisode(input)),
    searchEpisodes: (query, options) => (eventStore === undefined ? [] : eventStore.searchEpisodes(query, options)),
    // 用户对一次运行结果的反馈：写进 Episode；"以后都这样"或显式请求时生成候选规则草稿，确认后才生效（PRD M5-F6/F8 / M9-F3）。
    feedback: async (input = {}) => {
      const { runId = null, verdict, note = '', draft = false } = input
      if (!['useful', 'useless', 'correction', 'always'].includes(verdict)) return { ok: false, error: 'invalid-verdict' }
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const run = typeof runId === 'string' && runId !== '' ? eventStore.getRun(runId) : null
      const text = typeof note === 'string' ? note.slice(0, 200) : ''
      const summary = `反馈 ${verdict}${run?.ruleId ? `（规则 ${run.ruleId}）` : ''}${text === '' ? '' : `：${text}`}`
      const episode = eventStore.addEpisode({
        summary,
        detail: { runId, verdict, note: typeof note === 'string' ? note.slice(0, 500) : '', ruleId: run?.ruleId ?? null },
        source: 'feedback',
      })
      const result = { ok: episode.ok === true, episode, draft: null }
      if (episode.ok === true && (verdict === 'always' || draft === true) && run?.ruleId) {
        const rules = await rulesStore.list()
        const sourceRule = rules.find((item) => item.id === run.ruleId)
        if (sourceRule !== undefined) {
          const draftId = `feedback-${createHash('sha256').update(`${runId}:${episode.id}:${now()}`).digest('hex').slice(0, 16)}`
          const candidate = {
            ...sourceRule,
            id: `rule-fb-${draftId.slice(9)}`,
            name: `反馈候选：${sourceRule.name ?? sourceRule.id}`.slice(0, 120),
            mode: 'shadow',
            enabled: false,
            priority: sourceRule.priority ?? 0,
            meta: { ...(sourceRule.meta ?? {}), origin: 'feedback', originRunId: runId, originRuleId: sourceRule.id },
          }
          const stored = eventStore.addFeedbackDraft({
            id: draftId,
            runId,
            ruleId: sourceRule.id,
            kind: 'rule',
            draft: candidate,
          })
          if (stored.ok) result.draft = { id: stored.id, rule: candidate, status: 'pending' }
        }
      }
      return result
    },
    listFeedbackDrafts: (options) => (eventStore === undefined ? [] : eventStore.listFeedbackDrafts(options)),
    applyFeedbackDraft: async (id) => {
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const item = eventStore.getFeedbackDraft(id)
      if (item === null) return { ok: false, error: 'draft-not-found' }
      if (item.status !== 'pending') return { ok: false, error: 'draft-already-settled' }
      if (item.kind === 'rule') {
        const checked = validateRule(item.draft)
        if (!checked.ok) return { ok: false, error: checked.error }
        const rule = checked.rule ?? item.draft
        // 用户点了「应用」即确认过影子观察结果：草稿直接以 execute + enabled 上线，
        // 否则应用后没有任何可见效果（PRD M4-F6 反馈闭环）。
        const result = await rulesStore.upsert({ ...rule, enabled: true, mode: 'execute' })
        if (!result.ok) return { ok: false, error: result.error ?? 'rule-invalid' }
        eventStore.appendRuleRevision(result.rule)
        eventStore.settleFeedbackDraft(id, 'applied')
        auditAdmin('feedback-draft-applied', { ruleId: result.rule.id, detail: { draftId: id, sourceRuleId: item.ruleId } })
        return { ok: true, rule: result.rule, draftId: id }
      }
      return { ok: false, error: 'unsupported-draft-kind' }
    },
    listJobs: (options) => (eventStore === undefined ? [] : eventStore.listJobs(options)),
    // 管理面健康摘要：一个端点给出停机开关、预算、审批与队列的状态，供面板与排障使用。
    health: () => {
      const stats = eventStore?.stats?.() ?? {}
      const budget = budgetUsage()
      const openBreakers = breaker?.openRules?.() ?? []
      return {
        ok: !killSwitch && !budget.exceeded && openBreakers.length === 0,
        killSwitch,
        budget,
        rateLimitPerMinute,
        openBreakers,
        webhookEnabled: typeof webhookSecret === 'string' && webhookSecret !== '',
        pendingApprovals: eventStore?.listApprovals?.({ status: 'pending', limit: 100 }).length ?? 0,
        inboxUnread: eventStore?.countInbox?.({ status: 'unread' }) ?? 0,
        queuedJobs: stats.queuedJobs ?? 0,
        runningJobs: stats.runningJobs ?? 0,
        deadJobs: stats.deadJobs ?? 0,
        events: stats.events ?? 0,
        lastEventAt: eventStore?.listEvents?.({ limit: 1 })?.[0]?.receivedAt ?? null,
        ...(typeof extraHealth === 'function' ? extraHealth() : {}),
      }
    },
    cancelJob: cancelJobById,
    listEventSources,
    // 管理面看到的是 runId：内部解析到任务再走同一条取消路径（含审计）。
    cancelRun: (runId) => {
      const run = eventStore === undefined ? null : eventStore.getRun(runId)
      if (run === null || run === undefined) return { ok: false, error: 'run-not-found' }
      if (run.jobId === null || run.jobId === undefined) return { ok: false, error: 'run-without-job' }
      const result = cancelJobById(run.jobId)
      return result.ok
        ? { ...result, runId, jobId: run.jobId }
        : { ...result, ok: false, error: 'job-not-cancellable', runId, jobId: run.jobId }
    },
    // 取消进行中的审批：先落库为 cancelled，再中止对应任务，让等待审批的步骤尽快结束。
    cancelApproval: (id) => {
      if (eventStore === undefined) return { ok: false, error: 'approval-not-found' }
      const approval = eventStore.getApproval(id)
      if (approval === null || approval.status !== 'pending') return { ok: false, error: 'approval-not-found' }
      const settled = eventStore.settleApproval(id, { status: 'cancelled', detail: { actor: 'local-admin' } })
      let aborted = false
      if (approval.runId !== null && approval.runId !== undefined) {
        const jobId = eventStore.getRun(approval.runId)?.jobId
        if (jobId !== null && jobId !== undefined) aborted = worker?.abortJob(jobId) === true
      }
      try {
        eventStore.appendAudit({
          actor: 'local-admin',
          action: 'cancel-approval',
          decision: 'allowed',
          runId: approval.runId ?? null,
          detail: { approvalId: id, aborted },
        })
      } catch (error) {
        log(`personal-agent: cancel approval audit failed: ${error?.message ?? error}`)
      }
      return { ok: settled, aborted }
    },
    replayJob: (id) => {
      if (eventStore === undefined) return false
      const replayed = eventStore.replayJob(id)
      if (replayed) {
        try {
          eventStore.appendAudit({ actor: 'local-admin', action: 'replay-job', decision: 'allowed', detail: { jobId: id } })
        } catch (error) {
          log(`personal-agent: replay audit failed: ${error?.message ?? error}`)
        }
      }
      return replayed
    },
    // 按 run 重试：审批丢失或进程重启后 run 被收尾为失败，对应 job 仍是死信时重新排队。
    retryRun: (runId, { force = false } = {}) => {
      if (eventStore === undefined) return { ok: false, error: 'no-event-store' }
      const run = eventStore.getRun(runId)
      if (run === null) return { ok: false, error: 'run-not-found' }
      if (run.jobId === null || run.jobId === undefined) return { ok: false, error: 'run-without-job' }
      const job = eventStore.getJob(run.jobId)
      if (job === null) return { ok: false, error: 'job-not-found' }
      // 已经执行过写操作的运行默认不重放，避免重复副作用；管理员确认后可强制。
      const sideEffects = eventStore
        .listRunSteps(runId)
        .filter((step) => step.kind === 'tool_call' && ['write', 'c3'].includes(classifyActionRisk(step.detail?.tool)))
      if (sideEffects.length > 0 && force !== true) return { ok: false, error: 'run-has-side-effects', steps: sideEffects.length }
      if (!eventStore.replayJob(run.jobId)) return { ok: false, error: 'job-not-retryable', status: job.status }
      eventStore.appendAudit({ actor: 'local-admin', action: 'retry-run', decision: 'allowed', runId, detail: { jobId: run.jobId } })
      return { ok: true, jobId: run.jobId }
    },
    // 重启后只恢复「没有副作用」的中断运行：重放只是重新跑同一个提示词，
    // 不会重放已发生的写操作；每条运行最多恢复一次，避免重启风暴里的循环。
    // 审批步骤本身没有副作用：重启时仍未决的审批会被 recoverInterrupted 标成 lost，
    // 全部 lost（且至少有一条）说明动作从未执行，可以安全重放；
    // 已结算/失败/取消的审批无法证明没执行过，一律跳过。
    resumeInterruptedJobs: ({ limit = 10 } = {}) => {
      if (eventStore === undefined) return { resumed: [], skipped: [] }
      const resumed = []
      const skipped = []
      for (const run of eventStore.listInterruptedRuns({ limit })) {
        if (run.jobId === null || run.jobId === undefined) {
          skipped.push({ runId: run.runId, reason: 'no-job' })
          continue
        }
        if (eventStore.getSetting(`resume:${run.runId}`) === '1') {
          skipped.push({ runId: run.runId, reason: 'already-resumed' })
          continue
        }
        const steps = eventStore.listRunSteps(run.runId)
        const hasWriteStep = steps.some(
          (step) => step.kind === 'tool_call' && ['write', 'c3'].includes(classifyActionRisk(step.detail?.tool)),
        )
        const hasApprovalStep = steps.some((step) => step.kind === 'approval')
        const approvals = eventStore.listApprovals({ runId: run.runId })
        const approvalUncertain =
          hasApprovalStep && (approvals.length === 0 || approvals.some((row) => row.status !== 'lost'))
        if (hasWriteStep || approvalUncertain) {
          skipped.push({ runId: run.runId, reason: 'has-side-effects' })
          continue
        }
        if (eventStore.getJob(run.jobId)?.status !== 'failed') {
          skipped.push({ runId: run.runId, reason: 'job-not-failed' })
          continue
        }
        if (!eventStore.replayJob(run.jobId)) {
          skipped.push({ runId: run.runId, reason: 'replay-failed' })
          continue
        }
        eventStore.setSetting(`resume:${run.runId}`, '1')
        eventStore.appendAudit({ actor: 'local-admin', action: 'resume-run', decision: 'allowed', runId: run.runId, detail: { jobId: run.jobId } })
        resumed.push(run.runId)
      }
      return { resumed, skipped }
    },
    listRuns: (options) => (eventStore === undefined ? [] : eventStore.listRuns(options)),
    getRun: (runId) => (eventStore === undefined ? null : eventStore.getRun(runId)),
    listRunSteps: (runId) => (eventStore === undefined ? [] : eventStore.listRunSteps(runId)),
    listAudit: (options) => (eventStore === undefined ? [] : eventStore.listAudit(options)),
    appendAuditEntry: (entry) => (eventStore === undefined ? null : eventStore.appendAudit(entry)),
    verifyAudit: () => (eventStore === undefined ? { ok: true, entries: 0, brokenAt: null } : eventStore.verifyAudit()),
    pendingApprovals: () => (actionExecutor === undefined ? [] : actionExecutor.pendingApprovals()),
    listApprovals: (options) => (eventStore === undefined ? [] : eventStore.listApprovals(options)),
    listInbox: (options) => (eventStore === undefined ? [] : eventStore.listInbox(options)),
    markInboxRead: (id) => (eventStore === undefined ? false : eventStore.markInboxRead(id)),
    dismissInboxItem: (id) => (eventStore === undefined ? false : eventStore.deleteInboxItem(id)),
    saveSkill: saveSkillInput,
    // 演示学习桥：手机示范事件流 → 个人智能体技能表（保存仍为 candidate，需显式 promote）
    learnSkillFromDemonstration: (input = {}) => {
      const bridged = skillFromDemonstration(input)
      if (bridged.ok !== true) return bridged
      return saveSkillInput(bridged.skill)
    },
    // 技能包 manifest（M10）：导出为可移植 JSON，导入时重新走步骤校验且总是回到候选状态。
    exportSkill: (id) => {
      const skill = eventStore?.getSkill?.(id)
      if (skill === null || skill === undefined) return { ok: false, error: 'skill-not-found' }
      const tools = [...new Set(skill.steps.map((step) => step.cap))]
      return {
        ok: true,
        manifest: signManifest({
          manifestVersion: 1,
          name: skill.name,
          description: skill.description ?? '',
          version: skill.version,
          status: skill.status,
          enabled: skill.enabled !== false,
          fingerprint: skill.fingerprint,
          // 能力与风险由步骤推导，导入方不应信任 manifest 里自带的值。
          tools,
          risk: tools.some((cap) => classifyActionRisk(cap) === 'write') ? 'write' : 'read',
          steps: skill.steps,
          appliesTo: skill.appliesTo ?? [],
          pageFingerprint: skill.pageFingerprint ?? null,
        }),
      }
    },
    importSkill: (manifest) => {
      if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest) || manifest.manifestVersion !== 1) {
        return { ok: false, error: 'invalid-skill-manifest' }
      }
      const verified = verifyManifest(manifest)
      if (!verified.ok) return verified
      return saveSkillInput(manifest)
    },
    getSkill: (id) => (eventStore === undefined ? null : eventStore.getSkill(id)),
    listSkills: (options) => (eventStore === undefined ? [] : eventStore.listSkills(options)),
    promoteSkill: (id) => (eventStore === undefined ? false : eventStore.promoteSkill(id)),
    deleteSkill: (id) => (eventStore === undefined ? false : eventStore.deleteSkill(id)),
    setSkillEnabled: (id, enabled) => (eventStore === undefined ? false : eventStore.setSkillEnabled(id, enabled)),
    // MCP 连接器状态：只读，供管理面确认哪些服务与工具可用。
    mcpStatus: () => (mcpHub === null ? { servers: [], tools: [] } : { servers: mcpHub.status(), tools: mcpHub.listTools() }),
    setKillSwitch,
    listContentPackages,
    applyContentPackages,
    budgetUsage,
    // 只暴露非敏感的有效配置给管理面；密钥只给布尔值。
    config: () => ({
      dailyTokenBudget,
      dailyRunBudget,
      rateLimitPerMinute,
      quietHours: quietWindow,
      webhookEnabled: typeof webhookSecret === 'string' && webhookSecret !== '',
      runTimeoutMs: DEFAULT_RUN_TIMEOUT_MS,
      debounceWindowMs,
      alertThresholds: thresholds,
    }),
    state: () => ({
      screenState: engine.getScreenState(),
      deferredCount: engine.deferredCount(),
      rulesPath: rulesStore.filePath,
      recentDecisions: engine.history(),
      killSwitch,
      rateLimitPerMinute,
      debounceWindowMs,
      budget: budgetUsage(),
      eventStore: eventStore === undefined ? undefined : eventStore.stats(),
      persistedDecisions: eventStore === undefined ? undefined : eventStore.listDecisions({ limit: 20 }),
      pendingApprovalCount: eventStore === undefined ? undefined : eventStore.listApprovals({ status: 'pending', limit: 50 }).length,
      metrics: eventStore === undefined ? undefined : aggregateRuns(eventStore.listRuns({ limit: 200 })),
    }),
    metrics: () => {
      if (eventStore === undefined) return null
      const runs = eventStore.listRuns({ limit: 200 })
      return {
        ...aggregateRuns(runs),
        byRule: groupRuns(runs, (run) => run.ruleId),
        byModel: groupRuns(runs, (run) => run.model),
        events: summarizeEvents(eventStore.listEvents({ limit: 200 })),
        decisions: summarizeDecisions(eventStore.listDecisions({ limit: 200 })),
        approvals: summarizeApprovals(eventStore.listApprovals({ limit: 200 })),
      }
    },
    // 设备上下文快照：每类事件取最新一条，供控制台与模型上下文使用。
    contextSnapshot: () => {
      if (eventStore === undefined) return null
      const latest = eventStore.latestEvents([
        'notification_posted',
        'screen_state',
        'foreground_app',
        'battery_state',
        'connectivity_state',
      ])
      const pick = (type) => latest.find((item) => item.type === type) ?? null
      return {
        at: now(),
        notification: pick('notification_posted'),
        screen: pick('screen_state'),
        foregroundApp: pick('foreground_app'),
        battery: pick('battery_state'),
        connectivity: pick('connectivity_state'),
      }
    },
    // 诊断包（PRD M8-F4）：一次性汇总健康、统计、规则摘要、最近运行元数据与审计校验。
    // 刻意不含模型输入/输出、事件正文与内存里的原始决策，导出后可以直接交给支持人员。
    diagnostics: async () => {
      const runs = eventStore === undefined ? [] : eventStore.listRuns({ limit: 20 })
      return {
        generatedAt: new Date(now()).toISOString(),
        version: 2,
        killSwitch,
        rateLimitPerMinute,
        budget: budgetUsage(),
        webhookEnabled: typeof webhookSecret === 'string' && webhookSecret !== '',
        eventStore: eventStore === undefined ? undefined : eventStore.stats(),
        audit: eventStore === undefined ? undefined : eventStore.verifyAudit(),
        rules: (await rulesStore.list()).map((item) => ({
          id: item.id,
          enabled: item.enabled,
          mode: item.mode,
          trigger: item.trigger?.event,
          action: item.action?.type,
        })),
        // 运行只保留可诊断的元数据：去掉提示词哈希与输出摘要。
        runs: runs.map(({ promptHash, outputSummary, ...rest }) => rest),
      }
    },
    // OTLP/JSON 轨迹导出（PRD M8-F1）：只含元数据与摘要，不含正文。
    exportTrace: (runId) => (eventStore === undefined ? null : buildOtlpPayload({ eventStore, runId })),
    // 成本与配额仪表（PRD M8-F7）：按模型与规则统计已配置牌价的调用成本。
    costs: () => ({
      pricingConfigured: pricing.size > 0,
      ...costBreakdown(eventStore === undefined ? [] : eventStore.listRuns({ limit: 500 }), pricing),
    }),
  }
}
