// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * DshVisionBridge — 视觉链路的宿主模型桥接（去 magpie 依赖，spec §6.1/§11）
 *
 * 职责：把一张手机截图交给「当前 DSH 会话引用的视觉模型」定位，返回模型文本。
 * 走 DSH 已挂载的 ctx.llm + ctx.attachments，不硬编码任何外部网关地址。
 *
 * 关键行为：
 *   - 服务必须经 ctx.inject(['llm','attachments','agentDefaultModel']) 注入；
 *   - 模型优先取当前会话选中项（exec.agent.model.current()），回退默认模型；
 *   - 先用 llm.resolveModelInfo 校验 inputModalities 含 image；不支持则抛
 *     code='model-not-vision' 明确报错，绝不回退任何外部网关；
 *   - 截图经 attachments.admitPromptContent 准入后落盘（用户已确认接受落盘换零外部依赖）；
 *   - 所有失败都带明确 code，由上层转成中文提示。
 *
 * 纯工厂函数 + 注入 ctx，便于单测（mock ctx.inject 即可覆盖全部分支）。
 */

/** 生成带 code 的错误对象（vision-service 会原样透传 code 给上层）。 */
const err = (code, message) => Object.assign(new Error(message), { code })

/**
 * 创建宿主模型桥接。
 * @param {object} ctx Cordis 上下文（需要 inject）
 * @returns {{callModel: (q:object)=>Promise<{text:string}>, host: object}}
 */
export const createDshVisionBridge = (ctx = {}) => {
  const host = { llm: null, attachments: null, agentDefaultModel: null }
  try {
    const inject = typeof ctx.inject === 'function' ? ctx.inject : (deps, cb) => {
      // 测试场景可直接传 services；生产必须走 ctx.inject。
      const scoped = ctx.services ?? {}
      cb(scoped)
    }
    inject(['llm', 'attachments', 'agentDefaultModel'], (scoped) => {
      host.llm = scoped?.llm ?? null
      host.attachments = scoped?.attachments ?? null
      host.agentDefaultModel = scoped?.agentDefaultModel ?? null
    })
  } catch { /* 宿主未挂载这些服务：callModel 会给出明确错误 */ }

  /**
   * 把一张截图交给当前 DSH 会话引用的视觉模型定位，返回模型文本（JSON bbox）。
   * @param {object} q {prompt, imageBase64, mimeType, selection, signal}
   */
  const callModel = async (q = {}) => {
    const { llm, attachments, agentDefaultModel } = host
    if (!llm || typeof llm.stream !== 'function') {
      throw err('llm-unavailable', 'DSH 模型服务（ctx.llm）不可用，无法识图')
    }
    if (!attachments || typeof attachments.admitPromptContent !== 'function') {
      throw err('attachments-unavailable', 'DSH 附件服务（ctx.attachments）不可用，无法提交截图')
    }

    // 模型来源：优先当前会话选中的模型（exec.agent.model.current()），
    // 回退到 agentDefaultModel.currentSelection()（会话未记录选择时）。
    let selection = q.selection
    const valid = (s) => s && typeof s.provider === 'string' && typeof s.model === 'string' && s.provider && s.model
    if (!valid(selection) && agentDefaultModel && typeof agentDefaultModel.currentSelection === 'function') {
      try { selection = agentDefaultModel.currentSelection() } catch { /* ignore */ }
    }
    if (!valid(selection)) {
      throw err('no-model-selection', '当前会话没有选定模型，且没有可用的默认模型，无法识图')
    }

    // 视觉能力检测：inputModalities 含 image 才可用；不支持则明确报错，不回退外部网关。
    if (typeof llm.resolveModelInfo === 'function') {
      let info = null
      try { info = await llm.resolveModelInfo(selection.provider, selection.model, q.signal) } catch { /* 目录未收录时不臆断 */ }
      const modalities = info?.inputModalities
      if (Array.isArray(modalities) && !modalities.includes('image')) {
        throw err('model-not-vision', `当前模型 ${selection.provider}/${selection.model} 不支持图像输入，请在会话中切换到支持视觉（image）的模型后再试`)
      }
    }

    const content = [
      { type: 'text', text: q.prompt },
      { type: 'image', mediaType: /png/i.test(q.mimeType ?? '') ? 'image/png' : 'image/jpeg', data: q.imageBase64 },
    ]
    let admitted
    try {
      admitted = await attachments.admitPromptContent(content)
    } catch (e) {
      throw err('image-admit-failed', `截图准入失败：${e?.message ?? e}`)
    }

    let text = ''
    try {
      const stream = llm.stream({
        provider: selection.provider,
        model: selection.model,
        reasoningEffort: selection.reasoningEffort,
        messages: [{ role: 'user', content: admitted }],
        maxTokens: 300,
        signal: q.signal,
      })
      for await (const chunk of stream) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      }
    } catch (e) {
      throw err('vlm-invoke-failed', `视觉模型调用失败：${e?.message ?? e}`)
    }
    if (!text.trim()) throw err('vlm-empty', '视觉模型没有返回定位内容')
    return { text }
  }

  return { callModel, host }
}
