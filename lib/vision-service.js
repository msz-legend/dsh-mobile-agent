/**
 * VisionService — 视觉兜底识图服务（Task 4 调用层，spec §3/§5）
 *
 * 职责：把手机截图（Buffer/base64）经 DSH 现有 magpie 网关（支持 image 的模型）
 * 定位到目标元素的 bbox，再用 VisionLocator 换算成屏幕点击坐标。
 *
 * 边界（严格）：
 *   - 上传前必须由调用方用 PerceptionRouter.allowUploadForPerception + blocklist-guard C2 复核；
 *   - 截图/识图结果不落盘、不进配方、不含凭证；
 *   - 只返回坐标与 bbox，不直接驱动手机（执行仍走 phone_control，强制人工审批）；
 *   - VLM 输出解析失败/无 bbox → 保守返回 { ok:false }，不臆测坐标。
 * 依赖注入 fetch/model，便于单测；真实部署用全局 fetch + magpie 模型。
 */
import { locate, bboxCenter } from './vision-locator.js'

const DEFAULT_BASE_URL = 'http://127.0.0.1:3425/v1'
const DEFAULT_MODEL = 'uuapi/gpt-6.1-terra'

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
 * @param {function} [opts.fetchImpl] fetch 实现（默认全局 fetch）
 * @param {string} [opts.baseUrl] OpenAI 兼容网关 base（默认 magpie 本地）
 * @param {string} [opts.model] 支持 image 的视觉模型
 */
export const createVisionService = (opts = {}) => {
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (...a) => globalThis.fetch(...a)
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '')
  const model = opts.model ?? DEFAULT_MODEL

  /**
   * 在截图中定位目标元素。
   * @param {object} p
   * @param {Buffer|string} p.image 截图 Buffer 或 base64 字符串
   * @param {string} p.target 目标元素描述（自然语言）
   * @param {number} p.width 截图像素宽
   * @param {number} p.height 截图像素高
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
      const res = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
          ] }],
          max_tokens: 300,
        }),
      })
      if (!res?.ok) return { ok: false, reason: `vlm-http-${res?.status ?? 'unknown'}` }
      const j = typeof res.json === 'function' ? await res.json() : res._json
      content = j?.choices?.[0]?.message?.content ?? null
    } catch (e) {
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

  return { locateInScreenshot, parseVisionBBox, model, baseUrl }
}
