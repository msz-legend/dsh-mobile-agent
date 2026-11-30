// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * VisionLocator — 视觉定位坐标换算与窗口失效语义（Task 4）
 *
 * 参考 dsh-cua(0-999)/OS-Atlas(0-1000)/SeeClick([0,1])：
 *   - 模型返回 bbox/点用归一化坐标，须按**最近一次截图**的像素尺寸反算回屏幕/窗口坐标；
 *   - 窗口尺寸/旋转/多 display 变化 → 旧坐标失效，必须重截图（SCREENSHOT_REQUIRED/WINDOW_CHANGED）；
 *   - 系统栏 inset 偏移要扣除；字体缩放不要硬编码乘系数。
 * 纯函数，不实际调用 VLM（调用层把 VLM 输出喂进来），可单测。
 */

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN)

/**
 * 把归一化点换算成窗口内像素坐标。
 * @param {object} p
 * @param {number} p.x 归一化 x
 * @param {number} p.y 归一化 y
 * @param {'0-1000'|'0-999'|'0-1'} [p.scale] 归一化体系，默认 0-1000
 * @param {number} p.width 最近截图像素宽
 * @param {number} p.height 最近截图像素高
 * @param {number} [p.left] 窗口在屏幕的 x 偏移（默认 0）
 * @param {number} [p.top] 窗口在屏幕的 y 偏移（默认 0）
 * @returns {{x:number,y:number}} 屏幕坐标（已 clamp 到 [left,left+width]）
 */
export const denormalizePoint = (p = {}) => {
  const x = num(p.x)
  const y = num(p.y)
  const w = num(p.width)
  const h = num(p.height)
  if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(w) || Number.isNaN(h)) {
    throw new Error('vision-locator: invalid point or dimensions')
  }
  const scale = p.scale === '0-1' ? 1 : p.scale === '0-999' ? 999 : 1000
  const left = num(p.left) || 0
  const top = num(p.top) || 0
  const px = (x / scale) * w
  const py = (y / scale) * h
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
  return {
    x: Math.round(clamp(px + left, left, left + w)),
    y: Math.round(clamp(py + top, top, top + h)),
  }
}

/** bbox 取中心点（bbox 格式 [x1,y1,x2,y2] 归一化）。 */
export const bboxCenter = (bbox = []) => {
  if (!Array.isArray(bbox) || bbox.length !== 4 || bbox.some((v) => Number.isNaN(num(v)))) {
    throw new Error('vision-locator: invalid bbox')
  }
  return { x: (bbox[0] + bbox[2]) / 2, y: (bbox[1] + bbox[3]) / 2 }
}

/**
 * 判断旧截图/坐标是否因窗口变化而失效（dsh-cua SCREENSHOT_REQUIRED / WINDOW_CHANGED 语义）。
 */
export const isStale = (oldCtx = {}, nowCtx = {}) => {
  const keys = ['windowId', 'pixelWidth', 'pixelHeight', 'rotation', 'displayId']
  for (const k of keys) {
    if (oldCtx[k] !== undefined && nowCtx[k] !== undefined && oldCtx[k] !== nowCtx[k]) return true
  }
  return false
}

/**
 * 一次视觉定位的完整换算：VLM bbox（归一化）→ 屏幕点击坐标。
 * @returns {{point:{x,y}, stale:boolean, reason:string}}
 */
export const locate = (vlm = {}, ctx = {}) => {
  const stale = isStale(ctx.captureContext ?? {}, ctx.currentContext ?? {})
  if (stale) return { point: { x: -1, y: -1 }, stale: true, reason: 'window-changed-reshoot-required' }
  const center = Array.isArray(vlm.bbox) ? bboxCenter(vlm.bbox) : { x: num(vlm.x), y: num(vlm.y) }
  const point = denormalizePoint({
    x: center.x,
    y: center.y,
    scale: vlm.scale ?? '0-1000',
    width: ctx.captureContext?.pixelWidth ?? vlm.pixelWidth,
    height: ctx.captureContext?.pixelHeight ?? vlm.pixelHeight,
    left: ctx.captureContext?.left,
    top: ctx.captureContext?.top,
  })
  return { point, stale: false, reason: 'located' }
}
