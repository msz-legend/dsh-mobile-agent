// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 公共 LLM Client（PRD M4-F2，执行后端 B）。
 *
 * 把技能学习 worker 里的单轮调用抽成通用形态：
 * - 解析当前模型选择（agentDefaultModel.currentSelection）；
 * - 调 ctx.llm.stream，聚合成完整文本，带超时/abort；
 * - 识别 DSH 把上游失败编码成 finish chunk 的行为，不把失败误判为空输出；
 * - 可选 JSON 结构化输出与调用方校验。
 *
 * 纯单轮：不持有工具循环，不感知会话。带工具的多步任务属于后端 A。
 */

const err = (code, message) => Object.assign(new Error(message), { code })

const asUsage = (value) => {
  if (value === null || typeof value !== 'object') return null
  const input = Number.isFinite(value.inputTokens) ? value.inputTokens : Number.isFinite(value.promptTokens) ? value.promptTokens : undefined
  const output = Number.isFinite(value.outputTokens)
    ? value.outputTokens
    : Number.isFinite(value.completionTokens)
      ? value.completionTokens
      : undefined
  if (input === undefined && output === undefined) return null
  return { inputTokens: input ?? 0, outputTokens: output ?? 0 }
}

const validSelection = (selection) =>
  selection !== null &&
  typeof selection === 'object' &&
  typeof selection.provider === 'string' &&
  selection.provider.length > 0 &&
  typeof selection.model === 'string' &&
  selection.model.length > 0

/** 从模型输出里取出 JSON：容忍 ```json 代码块与前后说明文字。 */
export function extractJson(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return null
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : raw
  try {
    return JSON.parse(candidate)
  } catch {
    /* 继续尝试截取第一个对象 */
  }
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(candidate.slice(start, end + 1))
  } catch {
    return null
  }
}

export function createLlmClient({
  llm = null,
  agentDefaultModel = null,
  timeoutMs = 60_000,
  log = () => {},
} = {}) {
  const resolveSelection = () => {
    if (!agentDefaultModel || typeof agentDefaultModel.currentSelection !== 'function') return null
    try {
      const selection = agentDefaultModel.currentSelection()
      return validSelection(selection) ? selection : null
    } catch {
      return null
    }
  }

  /**
   * 单轮补全。失败抛错并带 code：llm-unavailable / llm-timeout / llm-aborted /
   * llm-failed / empty-output / invalid-json。
   */
  const complete = async ({
    prompt,
    system,
    maxTokens = 2_000,
    signal,
    selection: explicitSelection,
    onDelta,
  } = {}) => {
    if (typeof prompt !== 'string' || prompt.trim() === '') throw err('invalid-prompt', 'prompt is required')
    if (!llm || typeof llm.stream !== 'function') throw err('llm-unavailable', 'ctx.llm is not available')
    const selection = explicitSelection ?? resolveSelection()
    if (!validSelection(selection)) throw err('no-model-selection', 'no model selection available')

    const controller = new AbortController()
    let timedOut = false
    const timerId = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const onExternalAbort = () => controller.abort()
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onExternalAbort, { once: true })
    }

    const startedAt = Date.now()
    let text = ''
    let reasoning = ''
    let usage = null
    let streamFailure = null
    try {
      const messages = []
      if (typeof system === 'string' && system.trim() !== '') {
        messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
      }
      // DSH llm.stream 假定 content 是 content-block 数组，纯文本也要包成 block。
      messages.push({ role: 'user', content: [{ type: 'text', text: prompt }] })
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        messages,
        maxTokens,
        signal: controller.signal,
      })
      for await (const chunk of stream) {
        if (timedOut) break
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          if (typeof onDelta === 'function') onDelta(chunk.text)
        } else if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string') {
          reasoning += chunk.text
        } else if (chunk?.type === 'finish') {
          const seen = asUsage(chunk.usage)
          if (seen) usage = seen
          if (chunk.reason && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
            streamFailure = chunk.reason.failure ?? { code: 'llm-failed', message: 'stream finished with error' }
          }
        } else {
          const seen = asUsage(chunk?.usage)
          if (seen) usage = seen
        }
      }
    } catch (error) {
      if (timedOut) throw err('llm-timeout', `model call exceeded ${timeoutMs}ms`)
      if (controller.signal.aborted) throw err('llm-aborted', 'model call aborted by caller')
      throw err(error?.code ?? 'llm-failed', `model call failed: ${error?.message ?? error}`)
    } finally {
      clearTimeout(timerId)
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onExternalAbort)
    }
    if (timedOut) throw err('llm-timeout', `model call exceeded ${timeoutMs}ms`)
    if (controller.signal.aborted) throw err('llm-aborted', 'model call aborted by caller')
    if (streamFailure) {
      const code = typeof streamFailure.code === 'string' && streamFailure.code ? streamFailure.code : 'llm-failed'
      const detail = String(streamFailure.message ?? streamFailure.detail ?? 'model stream finished with error')
      throw err(code, `model call failed: ${detail}`)
    }
    if (text.trim() === '') {
      const hint = reasoning.trim() ? `; reasoning-only output: ${reasoning.trim().slice(0, 240)}` : ''
      throw err('empty-output', `model returned no text${hint}`)
    }
    log(`llm ok provider=${selection.provider} model=${selection.model} ms=${Date.now() - startedAt}`)
    return {
      text,
      reasoning,
      usage: usage ?? { inputTokens: 0, outputTokens: 0 },
      provider: selection.provider,
      model: selection.model,
      latencyMs: Date.now() - startedAt,
    }
  }

  /**
   * 结构化输出：调 complete 后解析 JSON；`validate(parsed)` 返回错误字符串或 null。
   * 校验失败最多重试一次（同 prompt 追加修正提示）。
   */
  const completeJson = async ({ validate = null, retries = 1, ...options } = {}) => {
    let lastError = null
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const prompt =
        attempt === 0
          ? options.prompt
          : `${options.prompt}\n\n上一次输出无法通过校验（${lastError}）。请只输出一个合法 JSON 对象，不要额外说明。`
      const result = await complete({ ...options, prompt })
      const parsed = extractJson(result.text)
      if (parsed === null) {
        lastError = 'invalid-json'
        continue
      }
      if (typeof validate === 'function') {
        const problem = validate(parsed)
        if (problem) {
          lastError = String(problem)
          continue
        }
      }
      return { ...result, json: parsed }
    }
    throw err('invalid-json', `model output failed JSON validation: ${lastError}`)
  }

  return { complete, completeJson, resolveSelection }
}
