// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * VisionService — 视觉兜底识图服务（Task 4 调用层，spec §3/§5）
 *
 * 职责：把手机截图（Buffer/base64）经「当前 DSH 会话引用的、支持 image 的模型」
 * 定位到目标元素的 bbox，再用 VisionLocator 换算成屏幕点击坐标。
 *
 * 本模块不直接发 HTTP、不依赖任何外部识图网关：模型调用由注入的 callModel 回调
 * 完成，真实实现在 index.js 中通过 ctx.llm + ctx.attachments 走 DSH 已挂载的模型
 * 客户端。视觉链路因此跟随用户在 DSH 里选中的模型，不再依赖 magpie 本地网关。
 *
 * 边界（严格）：
 *   - 上传前必须由调用方用 PerceptionRouter.allowUploadForPerception + blocklist-guard C2 复核；
 *   - 截图经 DSH attachments 准入后会持久化（DSH 不可变附件语义）；用户已确认接受落盘换零外部依赖；
 *   - 只返回坐标与 bbox，不直接驱动手机（执行仍走 phone_control，强制人工审批）；
 *   - VLM 输出解析失败/无 bbox → 保守返回 { ok:false }，不臆测坐标。
 *   - callModel 抛出的带 code 的错误原样透传（如 model-not-vision），由上层转成中文提示。
 */
import { locate, bboxCenter } from './vision-locator.js'

/** 从模型文本里尽力提取 {bbox:[...]} / {x,y}，失败返回 null。 */
export const parseVisionBBox = (text) => {
  if (typeof text !== 'string' || text.trim() === '') return null
  const cleaned = text.replace(/```json|```/g, '').trim()
  const m = cleaned.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const obj = JSON.parse(m[0])
    if (Array.isArray(obj.bbox) && obj.bbox.length === 4 && obj.bbox.every((n) => Number.isFinite(Number(n)))) {
      return { bbox: obj.bbox.map(Number) }
    }
    if (Number.isFinite(Number(obj.x)) && Number.isFinite(Number(obj.y))) {
      return { x: Number(obj.x), y: Number(obj.y) }
    }
    return null
  } catch { return null }
}

/**
 * 创建识图服务。
 * @param {object} opts
 * @param {function} [opts.callModel] 模型调用回调 ({prompt,imageBase64,mimeType}) => Promise<{text}|string>
 *        由宿主注入；实现必须走 DSH 已挂载的模型客户端（ctx.llm + ctx.attachments），
 *        并在模型不支持 image 模态时抛出带 code='model-not-vision' 的错误。
 * @param {string} [opts.model] 仅用于回显，标识当前视觉链路
 */
export const createVisionService = (opts = {}) => {
  const callModel = typeof opts.callModel === 'function' ? opts.callModel : null
  const model = opts.model ?? 'dsh-referenced-vision-model'

  /**
   * 在截图中定位目标元素。
   * @param {object} p
   * @param {Buffer|string} p.image 截图 Buffer 或 base64 字符串
   * @param {string} p.target 目标元素描述（自然语言）
   * @param {number} p.width 截图像素宽
   * @param {number} p.height 截图像素高
   * @param {string} [p.mimeType] 截图 MIME（默认 image/jpeg，手机 Path-D 截图为 JPEG）
   * @param {object} [p.captureContext] 最近截图上下文（windowId/pixelWidth/pixelHeight/rotation...）
   * @param {object} [p.currentContext] 当前上下文（用于判定坐标是否失效）
   * @returns {Promise<{ok:boolean, point?:{x,y}, bbox?:number[], scale:string, reason:string, raw?:string}>}
   */
  const locateInScreenshot = async (p = {}) => {
    const width = Number(p.width)
    const height = Number(p.height)
    if (!p.image || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { ok: false, reason: 'invalid-input' }
    }
    if (!callModel) return { ok: false, reason: 'vision-no-model-call' }
    let b64
    try {
      b64 = Buffer.isBuffer(p.image) || p.image instanceof Uint8Array
        ? Buffer.from(p.image).toString('base64')
        : String(p.image)
    } catch { return { ok: false, reason: 'invalid-image' } }

    const prompt = `In this Android screenshot (${width}x${height}), locate the UI element: ${p.target}. ` +
      `Reply ONLY a JSON object {"bbox":[x1,y1,x2,y2]} with coordinates normalized to 0-1000 relative to image width and height. No explanation.`

    let content
    try {
      const out = await callModel({
        prompt,
        imageBase64: b64,
        mimeType: p.mimeType ?? 'image/jpeg',
        selection: p.selection,
        signal: p.signal,
      })
      content = typeof out === 'string' ? out : (out?.text ?? null)
    } catch (e) {
      // 带 code 的错误（如 model-not-vision）原样透传，让上层给出中文提示
      if (e?.code) return { ok: false, reason: String(e.code), message: e?.message }
      return { ok: false, reason: `vlm-error:${e?.message ?? e}` }
    }

    const parsed = parseVisionBBox(content)
    if (parsed === null) return { ok: false, reason: 'vlm-no-bbox', raw: content }

    const captureContext = { pixelWidth: width, pixelHeight: height, ...(p.captureContext ?? {}) }
    const currentContext = { pixelWidth: width, pixelHeight: height, ...(p.currentContext ?? {}) }
    const vlm = parsed.bbox ? { bbox: parsed.bbox, scale: '0-1000' } : { x: parsed.x, y: parsed.y, scale: '0-1000' }
    const result = locate(vlm, { captureContext, currentContext })
    if (result.stale) return { ok: false, reason: result.reason, raw: content }
    const center = Array.isArray(parsed.bbox) ? bboxCenter(parsed.bbox) : { x: parsed.x, y: parsed.y }
    return {
      ok: true,
      point: result.point,
      bbox: parsed.bbox ?? null,
      center: { x: Math.round(center.x), y: Math.round(center.y) },
      scale: '0-1000',
      reason: 'located',
      raw: content,
    }
  }

  return { locateInScreenshot, parseVisionBBox, model }
}
