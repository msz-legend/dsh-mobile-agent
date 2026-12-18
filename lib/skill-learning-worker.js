// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * SkillLearningWorker — 后台把「这一轮手机操作」沉淀成 Skill 记录。
 *
 * 边界：
 *   - 不判断重复：把新场景与 SQL 里全部 Skill 一起交给 LLM，由 LLM 决定
 *     skip_duplicate / update_existing / create_new；
 *   - 本模块只负责取任务、组 prompt、调模型、校验输出、compare-and-commit、重试与死信；
 *   - 与手机工具返回链完全解耦：任何失败都只落在任务表，不影响原操作结果。
 */
import { LEARNING_DECISIONS, parseLearningDecision, redactTrace } from './skill-learning-schema.js'

const MAX_PROMPT_SKILLS = 200

const err = (code, message) => Object.assign(new Error(message), { code })

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const validSelection = (selection) =>
  selection !== null &&
  typeof selection === 'object' &&
  typeof selection.provider === 'string' &&
  selection.provider !== '' &&
  typeof selection.model === 'string' &&
  selection.model !== ''

/** 组装给 LLM 的受控 prompt：角色、三决策定义、输入 JSON、输出契约。 */
export function buildLearningPrompt({ job, catalog }) {
  const existingSkills = catalog.skills.slice(0, MAX_PROMPT_SKILLS).map((skill) => ({
    id: skill.id,
    activeVersion: skill.activeVersion,
    versions: skill.versions.map((version) => ({
      version: version.version,
      status: version.status,
      reason: version.reason,
      content: version.content,
    })),
  }))
  const payload = {
    newScenario: {
      sessionId: job.sessionId,
      turn: job.turn,
      trace: redactTrace(job.trace),
    },
    existingSkills,
    catalogHash: catalog.catalogHash,
  }
  const text = [
    '你是手机操作技能的沉淀器。请判断这次新的手机操作场景，应该跳过、更新已有技能，还是新建一条技能。',
    '',
    '决策定义：',
    `- ${LEARNING_DECISIONS[0]}：已有技能已覆盖同一场景与目标，或本次只带来无可复用的增量。不写入任何记录。`,
    `- ${LEARNING_DECISIONS[1]}：与已有技能相关，但带来了新的可复用信息（新增步骤、分支、注意事项或纠正），应合并。必须给出已有 skillId 与合并后的完整技能。`,
    `- ${LEARNING_DECISIONS[2]}：没有任何已有技能覆盖该场景与目标。必须给出完整的新技能。`,
    '',
    '硬性要求：',
    '1. 只依据 newScenario 中真实观察到的操作事实，不得臆造未出现的步骤或参数。',
    '2. 轨迹中的 [REDACTED] 表示已脱敏的用户内容，不要试图还原，也不要把它写进技能参数。',
    '3. 技能面向“场景 + 可复用操作知识”，procedure 描述做什么、目标是什么、为什么。',
    '4. 只输出一个 JSON 对象，不要输出任何解释、Markdown 围栏或多余文字。',
    '',
    '输出契约：',
    '{"decision":"skip_duplicate|update_existing|create_new","skillId":"update_existing 时为已有 id，否则 null","reason":"简短理由","skill":null,"confidence":0.0}',
    'skill 结构：{"schemaVersion":1,"title":"1-120 字","description":"4-2000 字","package":"包名或 null","scene":{"summary":"","signals":[]},"procedure":[{"action":"","target":"","purpose":""}],"caveats":[]}',
    '',
    '输入数据：',
    JSON.stringify(payload),
  ].join('\n')
  return { text, payload }
}

/**
 * @param {object} deps
 * @param {object} deps.store createSkillLearningStore 的返回值
 * @param {object} deps.llm 宿主 ctx.llm（需有 stream）
 * @param {object} [deps.agentDefaultModel] 宿主模型选择服务
 * @param {(message: string) => void} [deps.log]
 * @param {number} [deps.llmTimeoutMs] 单次模型调用超时
 * @param {number} [deps.pollIntervalMs] 后台轮询间隔
 * @param {string} [deps.owner] 租约持有者标识
 */
export function createSkillLearningWorker({
  store,
  llm,
  agentDefaultModel = null,
  log = () => {},
  llmTimeoutMs = 30_000,
  pollIntervalMs = 15_000,
  owner = `worker-${Math.random().toString(36).slice(2, 10)}`,
} = {}) {
  let disposed = false
  let busy = false
  let timer = null
  let inFlight = null
  let started = false
  /** 进行中的模型调用控制器：dispose 时中断，避免关停后仍挂着请求。 */
  let activeController = null

  const resolveSelection = () => {
    if (!agentDefaultModel || typeof agentDefaultModel.currentSelection !== 'function') return null
    try {
      const selection = agentDefaultModel.currentSelection()
      return validSelection(selection) ? selection : null
    } catch {
      return null
    }
  }

  /** 调模型拿文本；超时用 AbortController 中断，并区分超时与上游错误。 */
  const callModel = async ({ prompt, selection }) => {
    if (!llm || typeof llm.stream !== 'function') throw err('llm-unavailable', 'ctx.llm is not available')
    const controller = new AbortController()
    activeController = controller
    let timedOut = false
    const timerId = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, llmTimeoutMs)
    let text = ''
    let reasoning = ''
    let streamFailure = null
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        // DSH llm.stream 内部假定每条 message 的 content 是 content-block 数组
        // （contentHasImage 会调用 content.some(...)），传裸字符串会抛
        // "content.some is not a function"。纯文本 prompt 也要包成 {type:'text'} block。
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: 8_000,
        signal: controller.signal,
      })
      for await (const chunk of stream) {
        if (timedOut || disposed) break
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          reasoning += chunk.text
        } else if (chunk?.type === 'finish' && chunk.reason) {
          // DSH 的 llm.stream 把上游失败编码成 finish chunk 并正常结束流，而不是抛异常。
          // 不识别就会把任意模型失败误判成 empty-output，并丢掉真实错误码。
          if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
            streamFailure = chunk.reason.failure ?? { code: 'llm-failed', message: 'stream finished with error' }
          }
        }
      }
    } catch (error) {
      if (timedOut) throw err('llm-timeout', `model call exceeded ${llmTimeoutMs}ms`)
      if (disposed) throw err('llm-aborted', 'worker disposed during model call')
      throw err(error?.code ?? 'llm-failed', `model call failed: ${error?.message ?? error}`)
    } finally {
      clearTimeout(timerId)
      if (activeController === controller) activeController = null
    }
    if (timedOut) throw err('llm-timeout', `model call exceeded ${llmTimeoutMs}ms`)
    if (disposed) throw err('llm-aborted', 'worker disposed during model call')
    if (streamFailure) {
      const code = typeof streamFailure.code === 'string' && streamFailure.code ? streamFailure.code : 'llm-failed'
      const detail = String(streamFailure.message ?? streamFailure.detail ?? 'model stream finished with error')
      throw err(code, `model call failed: ${detail}`)
    }
    if (text.trim() === '') {
      const hint = reasoning.trim() ? `; reasoning-only output: ${reasoning.trim().slice(0, 240)}` : ''
      throw err('empty-output', `model returned no text${hint}`)
    }
    return text
  }

  /** 处理一条已认领的任务；所有失败都落回任务表，不向上抛。 */
  const processJob = async (job) => {
    const catalog = await store.readCatalog()
    const selection = resolveSelection()
    if (selection === null) {
      await store.failJob({ jobId: job.id, errorCode: 'no-model-selection', errorMessage: 'no model selection available' })
      return { status: 'retry', code: 'no-model-selection' }
    }

    let text
    try {
      const { text: prompt } = buildLearningPrompt({ job, catalog })
      text = await callModel({ prompt, selection })
    } catch (error) {
      const code = error?.code ?? 'llm-failed'
      const outcome = await store.failJob({ jobId: job.id, errorCode: code, errorMessage: String(error?.message ?? error) })
      log(`skill learning: job ${job.id} failed (${code}) -> ${outcome?.status ?? 'unknown'}`)
      return { status: outcome?.status ?? 'retry', code }
    }

    const parsed = parseLearningDecision(text)
    if (!parsed.ok) {
      const outcome = await store.failJob({ jobId: job.id, errorCode: parsed.code, errorMessage: parsed.error })
      log(`skill learning: job ${job.id} rejected output (${parsed.code}) -> ${outcome?.status ?? 'unknown'}`)
      return { status: outcome?.status ?? 'retry', code: parsed.code }
    }

    const applied = await store.applyDecision({
      jobId: job.id,
      owner,
      catalogHash: catalog.catalogHash,
      decision: parsed.decision,
    })
    if (!applied.ok) {
      const outcome = await store.failJob({
        jobId: job.id,
        errorCode: applied.code,
        errorMessage: applied.error ?? applied.code,
      })
      log(`skill learning: job ${job.id} not applied (${applied.code}) -> ${outcome?.status ?? 'unknown'}`)
      return { status: outcome?.status ?? 'retry', code: applied.code }
    }
    log(`skill learning: job ${job.id} ${applied.decision}${applied.skillId ? ` ${applied.skillId} v${applied.version}` : ''}`)
    return { status: 'succeeded', decision: applied.decision, skillId: applied.skillId ?? null, version: applied.version ?? null }
  }

  /** 认领并处理一条任务；空闲时返回 idle。 */
  const runOnce = async () => {
    if (disposed) return { status: 'disposed' }
    if (busy) return { status: 'busy' }
    busy = true
    try {
      const job = await store.claimNext({ owner, leaseMs: Math.max(llmTimeoutMs * 2, 60_000) })
      if (job === null) return { status: 'idle' }
      return await processJob(job)
    } catch (error) {
      log(`skill learning: runOnce failed: ${error?.message ?? error}`)
      return { status: 'error', code: 'worker-error' }
    } finally {
      busy = false
    }
  }

  const schedule = (delay) => {
    if (disposed) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void tick()
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
  }

  const tick = async () => {
    if (disposed) return
    inFlight = runOnce()
    let result
    try {
      result = await inFlight
    } finally {
      inFlight = null
    }
    if (disposed) return
    // 队列可能还有积压：立刻再跑一轮；空闲才进入轮询。
    if (result?.status === 'succeeded' || result?.status === 'retry' || result?.status === 'busy') {
      schedule(0)
      return
    }
    schedule(pollIntervalMs)
  }

  return {
    runOnce,

    /** 后台轮询启动；重复调用无副作用。 */
    start() {
      if (started || disposed) return
      started = true
      schedule(0)
    },

    /** 有新任务入队时唤醒（监听器调用，fire-and-forget）。 */
    notify() {
      if (disposed) return
      if (!started) return
      if (busy) return
      schedule(0)
    },

    isRunning: () => started && !disposed,

    dispose() {
      disposed = true
      started = false
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      // 中断进行中的模型调用，避免关停后仍有挂起请求。
      try {
        activeController?.abort()
      } catch {
        /* ignore */
      }
      try {
        inFlight?.catch?.(() => {})
      } catch {
        /* ignore */
      }
    },
  }
}
