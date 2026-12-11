// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 坐标空间换算（写期工具，决策⑪：运行时不自动换算）。
 *
 * 本机 OPPO PKB110 实测两个空间：
 *   - ui-tree    1256×2760  get_ui_tree 观测坐标系（点按/手势以它为准）
 *   - screenshot 1080×2373  截图像素坐标系
 * 录制 recipe 时坐标来自 UI 树；人工从截图读坐标时必须先换算，否则点偏。
 */

/** 已知设备空间表；新设备接入时在此登记实测分辨率。 */
export const KNOWN_SPACES = Object.freeze({
  'ui-tree': Object.freeze({ width: 1256, height: 2760 }),
  screenshot: Object.freeze({ width: 1080, height: 2373 }),
})

const isSpace = (space) =>
  space !== null && typeof space === 'object' &&
  Number.isFinite(space.width) && space.width > 0 &&
  Number.isFinite(space.height) && space.height > 0

/** 通用点换算：from/to 均为 {width,height}；等比缩放并四舍五入。 */
export function convertPoint(point, from, to) {
  if (!isSpace(from) || !isSpace(to)) throw new Error('from/to must be {width, height}')
  if (point === null || typeof point !== 'object' ||
      !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error('point must be {x, y} with finite numbers')
  }
  return {
    x: Math.round((point.x * to.width) / from.width),
    y: Math.round((point.y * to.height) / from.height),
  }
}

/** 通用矩形换算：输入 {x, y, width, height}，尺寸同样等比缩放。 */
export function convertRect(rect, from, to) {
  if (!isSpace(from) || !isSpace(to)) throw new Error('from/to must be {width, height}')
  if (rect === null || typeof rect !== 'object' ||
      !Number.isFinite(rect.x) || !Number.isFinite(rect.y) ||
      !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
    throw new Error('rect must be {x, y, width, height} with finite numbers')
  }
  return {
    x: Math.round((rect.x * to.width) / from.width),
    y: Math.round((rect.y * to.height) / from.height),
    width: Math.max(1, Math.round((rect.width * to.width) / from.width)),
    height: Math.max(1, Math.round((rect.height * to.height) / from.height)),
  }
}

/** 按空间名换算点；空间名未登记时抛错（不猜测分辨率）。 */
export function convertPointBetweenSpaces(point, { from, to, spaces = KNOWN_SPACES } = {}) {
  const source = spaces[from]
  const target = spaces[to]
  if (!source) throw new Error(`unknown space: ${from} (known: ${Object.keys(spaces).join(', ')})`)
  if (!target) throw new Error(`unknown space: ${to} (known: ${Object.keys(spaces).join(', ')})`)
  return convertPoint(point, source, target)
}
