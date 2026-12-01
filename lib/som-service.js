import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

const FONT = {
  0: ['111', '101', '101', '101', '111'],
  1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'],
  5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'],
  7: ['111', '001', '010', '010', '010'],
  8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111'],
}

const COLORS = [
  [255, 72, 72],
  [72, 255, 140],
  [72, 168, 255],
  [255, 200, 64],
  [200, 112, 255],
  [64, 255, 255],
]

function warn(log, message, extra) {
  try {
    if (typeof log === 'function') log(message, extra)
    else if (log && typeof log.warn === 'function') log.warn(message, extra)
    else if (log && typeof log.error === 'function') log.error(message, extra)
  } catch {}
}

function boundMessage(value) {
  return String(value ?? '').slice(0, 600)
}

function currentDay() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function firstNonEmpty(...values) {
  for (const value of values) {
    if (value === null || value === undefined) continue
    const text = String(value).trim()
    if (text) return text
  }
  return ''
}

function normalizeBounds(value) {
  let left
  let top
  let right
  let bottom

  if (Array.isArray(value) && value.length >= 4) {
    left = Number(value[0])
    top = Number(value[1])
    right = Number(value[2])
    bottom = Number(value[3])
  } else if (value && typeof value === 'object') {
    left = Number(value.left ?? value.l ?? value.x)
    top = Number(value.top ?? value.t ?? value.y)
    const width = Number(value.width ?? value.w)
    const height = Number(value.height ?? value.h)
    right = Number(value.right ?? value.r ?? (Number.isFinite(left) && Number.isFinite(width) ? left + width : NaN))
    bottom = Number(value.bottom ?? value.b ?? (Number.isFinite(top) && Number.isFinite(height) ? top + height : NaN))
  }

  if (![left, top, right, bottom].every((number) => Number.isFinite(number))) return null
  if (right <= left || bottom <= top) return null
  return [Math.round(left), Math.round(top), Math.round(right), Math.round(bottom)]
}

export function collectUiMarks(uiTree) {
  const marks = []
  const visited = new WeakSet()

  function visit(node, depth) {
    if (!node || depth > 16) return
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    if (visited.has(node)) return
    visited.add(node)

    const box = normalizeBounds(node.bounds ?? node.frame ?? node.rect)
    if (box) {
      const text = firstNonEmpty(node.text, node.description, node.resourceId, node.class, node.className).slice(0, 160)
      if (text) marks.push({ box, text, source: 'ui' })
    }

    const children = node.children ?? node.nodes ?? []
    if (Array.isArray(children)) {
      for (const child of children) visit(child, depth + 1)
    }
  }

  visit(uiTree, 0)
  return marks
}

function collectOcrMarks(ocr) {
  if (!ocr || ocr.status !== 'ok' || !Array.isArray(ocr.boxes)) return []
  const marks = []
  for (const box of ocr.boxes) {
    const left = Number(box?.left)
    const top = Number(box?.top)
    const width = Number(box?.width)
    const height = Number(box?.height)
    if (![left, top, width, height].every((value) => Number.isFinite(value)) || width <= 0 || height <= 0) continue
    const text = firstNonEmpty(box?.text).slice(0, 160)
    if (!text) continue
    marks.push({
      box: [Math.round(left), Math.round(top), Math.round(left + width), Math.round(top + height)],
      text,
      source: 'ocr',
    })
  }
  return marks
}

function area(box) {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1])
}

function intersectionArea(a, b) {
  const left = Math.max(a[0], b[0])
  const top = Math.max(a[1], b[1])
  const right = Math.min(a[2], b[2])
  const bottom = Math.min(a[3], b[3])
  if (right <= left || bottom <= top) return 0
  return (right - left) * (bottom - top)
}

export function dedupeMarks(marks) {
  const kept = []
  for (const mark of marks) {
    const duplicate = kept.some((entry) => {
      const intersection = intersectionArea(entry.box, mark.box)
      const union = area(entry.box) + area(mark.box) - intersection
      return union > 0 && intersection / union > 0.8
    })
    if (!duplicate) kept.push(mark)
  }
  return kept
}

function setPixel(data, width, height, x, y, color) {
  if (x < 0 || y < 0 || x >= width || y >= height) return
  const offset = (y * width + x) * 4
  data[offset] = color[0]
  data[offset + 1] = color[1]
  data[offset + 2] = color[2]
  data[offset + 3] = 255
}

function fillRect(data, width, height, left, top, right, bottom, color) {
  for (let y = Math.max(0, top); y < Math.min(height, bottom); y += 1) {
    for (let x = Math.max(0, left); x < Math.min(width, right); x += 1) {
      setPixel(data, width, height, x, y, color)
    }
  }
}

function strokeRect(data, width, height, box, color, thickness = 2) {
  const [left, top, right, bottom] = box
  fillRect(data, width, height, left, top, right, Math.min(height, top + thickness), color)
  fillRect(data, width, height, left, Math.max(0, bottom - thickness), right, bottom, color)
  fillRect(data, width, height, left, top, Math.min(width, left + thickness), bottom, color)
  fillRect(data, width, height, Math.max(0, right - thickness), top, right, bottom, color)
}

function drawLabel(data, width, height, box, id, color) {
  const scale = 2
  const digits = String(id)
  const labelWidth = digits.length * (3 * scale + scale) + 4
  const labelHeight = 5 * scale + 4
  const left = Math.max(0, Math.min(width - labelWidth, box[0]))
  const top = box[1] - labelHeight >= 0 ? box[1] - labelHeight : Math.min(height - labelHeight, box[1])
  fillRect(data, width, height, left, top, left + labelWidth, top + labelHeight, [0, 0, 0])

  let cursor = left + 2
  for (const digit of digits) {
    const glyph = FONT[digit] ?? FONT[0]
    for (let row = 0; row < glyph.length; row += 1) {
      for (let column = 0; column < glyph[row].length; column += 1) {
        if (glyph[row][column] !== '1') continue
        fillRect(
          data,
          width,
          height,
          cursor + column * scale,
          top + 2 + row * scale,
          cursor + (column + 1) * scale,
          top + 2 + (row + 1) * scale,
          color,
        )
      }
    }
    cursor += 3 * scale + scale
  }
}

function clampBox(box, width, height) {
  const left = Math.max(0, Math.min(width - 1, box[0]))
  const top = Math.max(0, Math.min(height - 1, box[1]))
  const right = Math.max(left + 1, Math.min(width, box[2]))
  const bottom = Math.max(top + 1, Math.min(height, box[3]))
  return [left, top, right, bottom]
}

function loadScreenshotPng(screenshot) {
  const mimeType = String(screenshot?.mimeType ?? '').toLowerCase()
  const imagePath = String(screenshot?.imagePath ?? '')
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg' || /\.(jpe?g)$/i.test(imagePath)) {
    return { status: 'unsupported-format', reason: 'SoM overlay supports PNG screenshots only' }
  }

  let bytes = null
  if (Buffer.isBuffer(screenshot)) bytes = screenshot
  else if (Buffer.isBuffer(screenshot?.imageData)) bytes = screenshot.imageData
  else if (imagePath && fs.existsSync(imagePath)) bytes = fs.readFileSync(imagePath)

  if (!bytes || !bytes.length) {
    return { status: 'error', code: 'som-image-missing', message: 'Screenshot image not available for SoM' }
  }
  return { bytes }
}

export function createSomService({ storeDir, log } = {}) {
  const rootDir = path.resolve(String(storeDir || '.'))

  async function annotate({ screenshot, ocr, uiTree, marksLimit = 40 } = {}) {
    try {
      const loaded = loadScreenshotPng(screenshot)
      if (loaded.status) return loaded

      let PNG
      try {
        ;({ PNG } = nodeRequire('pngjs'))
      } catch (error) {
        return {
          status: 'error',
          code: 'som-pngjs-missing',
          message: boundMessage(error?.message || error),
          marks: [],
        }
      }

      const image = PNG.sync.read(loaded.bytes)
      const rawMarks = [...collectOcrMarks(ocr), ...collectUiMarks(uiTree)]
      const limit = Math.max(1, Math.min(200, Math.round(Number(marksLimit) || 40)))
      const uniqueMarks = dedupeMarks(rawMarks).slice(0, limit)
      const marks = uniqueMarks.map((mark, index) => ({
        id: index + 1,
        box: clampBox(mark.box, image.width, image.height),
        text: String(mark.text).slice(0, 160),
        source: mark.source === 'ocr' ? 'ocr' : 'ui',
      }))

      marks.forEach((mark, index) => {
        const color = COLORS[index % COLORS.length]
        strokeRect(image.data, image.width, image.height, mark.box, color)
        drawLabel(image.data, image.width, image.height, mark.box, mark.id, color)
      })

      const annotatedBytes = PNG.sync.write(image)
      const sourceSha = String(screenshot?.imageSha256 ?? '')
      const sha = /^[a-f0-9]{64}$/.test(sourceSha)
        ? sourceSha
        : crypto.createHash('sha256').update(loaded.bytes).digest('hex')
      const directory = path.resolve(rootDir, 'screenshots', currentDay())
      const imagePath = path.resolve(directory, `${sha}-som.png`)
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(imagePath, annotatedBytes)

      return {
        status: 'ok',
        imageRef: `som://${sha}`,
        imagePath,
        marks,
        annotatedBytes: annotatedBytes.length,
      }
    } catch (error) {
      warn(log, '[phone] SoM overlay failed', error?.message || String(error))
      return {
        status: 'error',
        code: 'som-failed',
        message: boundMessage(error?.message || error),
        marks: [],
      }
    }
  }

  return { annotate }
}

export default createSomService
