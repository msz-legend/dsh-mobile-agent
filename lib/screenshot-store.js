import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function warn(log, message, extra) {
  try {
    if (typeof log === 'function') log(message, extra)
    else if (log && typeof log.warn === 'function') log.warn(message, extra)
    else if (log && typeof log.error === 'function') log.error(message, extra)
  } catch {}
}

function toJsonSafe(value) {
  if (value === null || value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return null
  }
}

function normalizeFormat(format) {
  const raw = String(format ?? 'png').toLowerCase()
  if (raw === 'jpg' || raw === 'jpeg') {
    return { extension: 'jpg', mimeType: 'image/jpeg' }
  }
  return { extension: 'png', mimeType: 'image/png' }
}

function currentDay() {
  const now = new Date()
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// P0-5 磁盘保留策略：screenshots/<day> 目录按天累积会无限增长；保存时顺手只保留最近 N 天。
const RETAIN_DAYS = 7
function sweepOldDays(rootDir, keepDay) {
  try {
    const base = path.join(rootDir, 'screenshots')
    if (!fs.existsSync(base)) return
    const days = fs.readdirSync(base, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name))
      .map((d) => d.name)
      .sort()
    for (const name of days.slice(0, Math.max(0, days.length - RETAIN_DAYS))) {
      if (name === keepDay) continue
      fs.rmSync(path.join(base, name), { recursive: true, force: true })
    }
  } catch {}
}

function safeSegment(value, fallback, maxLength = 120) {
  let text = String(value ?? '')
  try {
    text = path.basename(text)
  } catch {}
  text = text.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, maxLength)
  return text || fallback
}

function decodeImageData(imageData) {
  if (Buffer.isBuffer(imageData)) return Buffer.from(imageData)
  if (imageData instanceof Uint8Array) return Buffer.from(imageData.buffer, imageData.byteOffset, imageData.byteLength)
  if (imageData instanceof ArrayBuffer) return Buffer.from(imageData)
  if (typeof imageData === 'string') {
    let text = imageData.trim()
    const dataUri = /^data:[^,]*;base64,(.*)$/is.exec(text)
    if (dataUri) text = dataUri[1]
    return Buffer.from(text.replace(/\s+/g, ''), 'base64')
  }
  if (Array.isArray(imageData) && imageData.every((entry) => Number.isInteger(entry) && entry >= 0 && entry <= 255)) {
    return Buffer.from(imageData)
  }
  throw new Error('imageData must be a Buffer, Uint8Array, ArrayBuffer, base64 string, or byte array')
}

function parsePngSize(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (!width || !height) return null
  return { width, height }
}

function isJpegSof(marker) {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

function parseJpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1
      continue
    }
    let marker = bytes[offset + 1]
    while (marker === 0xff && offset + 2 < bytes.length) {
      offset += 1
      marker = bytes[offset + 1]
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xd9 || marker === 0xda) break
    const segmentLength = bytes.readUInt16BE(offset + 2)
    if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) break
    if (isJpegSof(marker) && offset + 9 <= bytes.length) {
      const height = bytes.readUInt16BE(offset + 5)
      const width = bytes.readUInt16BE(offset + 7)
      if (width && height) return { width, height }
    }
    offset += 2 + segmentLength
  }
  return null
}

function parseImageSize(bytes, mimeType) {
  const parsed = mimeType === 'image/png' ? parsePngSize(bytes) : parseJpegSize(bytes)
  return parsed ?? { width: null, height: null }
}

function finiteOrNull(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : null
}

export function createScreenshotStore({ storeDir, attachments, log } = {}) {
  const rootDir = path.resolve(String(storeDir || '.'))
  /** 本次进程内保存过的截图，供 screenshotRef → Buffer 反查；不落额外索引。 */
  // P0-5：无界缓存会在长时间运行的会话里把整张截图永久钉在内存 → OOM。
  // 改为双上限 LRU：条数 + 字节双维度，超限按最旧未使用淘汰（Map 迭代序即插入序）。
  const byRef = new Map()
  const MAX_ENTRIES = 24
  const MAX_BYTES = 96 * 1024 * 1024
  let totalBytes = 0
  const remember = (imageRef, entry) => {
    const existing = byRef.get(imageRef)
    if (existing) {
      totalBytes -= existing.bytes?.length ?? 0
      byRef.delete(imageRef)
    }
    byRef.set(imageRef, entry)
    totalBytes += entry.bytes.length
    while (byRef.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
      const oldestKey = byRef.keys().next().value
      if (oldestKey === undefined) break
      const oldest = byRef.get(oldestKey)
      totalBytes -= oldest?.bytes?.length ?? 0
      byRef.delete(oldestKey)
    }
  }

  async function save({
    instructionId,
    imageData,
    format = 'png',
    width,
    height,
    name,
  } = {}) {
    const bytes = decodeImageData(imageData)
    if (!bytes.length) throw new Error('imageData is empty')

    const { extension, mimeType } = normalizeFormat(format)
    const safeId = safeSegment(instructionId, 'screenshot')
    const day = currentDay()
    const directory = path.resolve(rootDir, 'screenshots', day)
    const imagePath = path.resolve(directory, `${safeId}.${extension}`)
    const relative = path.relative(directory, imagePath)
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error('Refusing to write screenshot outside screenshot directory')
    }

    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(imagePath, bytes)
    sweepOldDays(rootDir, day)

    const imageSha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    const parsed = parseImageSize(bytes, mimeType)
    const imageRef = `screenshot://${imageSha256}`
    remember(imageRef, {
      bytes,
      mimeType,
      width: finiteOrNull(width) ?? parsed.width,
      height: finiteOrNull(height) ?? parsed.height,
      imagePath,
    })
    let attachment = null
    if (attachments && typeof attachments.saveImages === 'function') {
      try {
        const saved = await attachments.saveImages([
          {
            data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            mediaType: mimeType,
            name: safeSegment(name, `${safeId}.${extension}`, 180),
          },
        ])
        attachment = toJsonSafe(Array.isArray(saved) ? saved[0] ?? null : saved)
      } catch (error) {
        warn(log, '[phone] screenshot attachment save failed', error?.message || String(error))
        attachment = null
      }
    }

    return {
      imageRef,
      // Tool descriptions promise screenshotRef; keep both names for compatibility
      // with vision_locate and the attachment pipeline.
      screenshotRef: imageRef,
      imagePath,
      imageSha256,
      imageBytes: bytes.length,
      mimeType,
      width: finiteOrNull(width) ?? parsed.width,
      height: finiteOrNull(height) ?? parsed.height,
      attachment,
    }
  }

  /**
   * 解析 phone_observe / phone_screenshot 返回的 screenshotRef。
   * 只接受本进程保存过的引用；重启后需要通过工具重新截图，避免任意路径读取。
   */
  function load(ref) {
    if (typeof ref !== 'string' || !ref.startsWith('screenshot://')) return null
    const entry = byRef.get(ref)
    if (!entry) return null
    // LRU touch：重新插入把该条目移到最新端，避免热引用被淘汰。
    byRef.delete(ref)
    byRef.set(ref, entry)
    return entry
  }

  return { save, load }
}

export default createScreenshotStore
