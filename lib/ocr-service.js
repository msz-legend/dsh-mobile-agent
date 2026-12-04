import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const DEFAULT_EXECUTABLE_PATH = 'C:\\Program Files\\Tesseract-OCR\\tesseract.exe'
const MAX_BOXES = 200
const MAX_TEXT_CHARS = 10000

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

function normalizeLanguageList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const result = []
  for (const entry of value) {
    const language = String(entry ?? '').trim().toLowerCase()
    if (!language || seen.has(language)) continue
    seen.add(language)
    result.push(language)
  }
  return result
}

function requestedParts(language) {
  return String(language ?? '')
    .split(/[+,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
}

function languagesSupported(language, availableLanguages) {
  const parts = requestedParts(language)
  if (!parts.length) return false
  return parts.every((part) => availableLanguages.includes(part))
}

export function parseTesseractTsv(tsv) {
  const raw = String(tsv ?? '').replace(/^\uFEFF/, '')
  const lines = raw.split(/\r?\n/).filter((line) => line.trim())
  if (!lines.length) return { text: '', boxes: [] }

  const headers = lines[0].split('\t').map((header) => header.trim())
  const column = {}
  for (let i = 0; i < headers.length; i += 1) column[headers[i]] = i

  const read = (cells, key, fallbackIndex) => {
    const index = column[key]
    return cells[index !== undefined ? index : fallbackIndex] ?? ''
  }

  const boxes = []
  for (let lineIndex = 1; lineIndex < lines.length && boxes.length < MAX_BOXES; lineIndex += 1) {
    const cells = lines[lineIndex].split('\t')
    const levelValue = String(read(cells, 'level', 0)).trim()
    const level = Number(levelValue)
    if (levelValue !== '5' && !(Number.isFinite(level) && level >= 5)) continue

    const confidence = Number(read(cells, 'conf', 10))
    if (!Number.isFinite(confidence) || confidence < 30) continue

    const text = String(read(cells, 'text', 11)).trim()
    if (!text) continue

    const left = Number(read(cells, 'left', 6))
    const top = Number(read(cells, 'top', 7))
    const width = Number(read(cells, 'width', 8))
    const height = Number(read(cells, 'height', 9))
    if (![left, top, width, height].every((value) => Number.isFinite(value))) continue

    boxes.push({
      text: text.slice(0, 200),
      left: Math.max(0, Math.round(left)),
      top: Math.max(0, Math.round(top)),
      width: Math.max(0, Math.round(width)),
      height: Math.max(0, Math.round(height)),
      confidence: Math.round(confidence * 100) / 100,
    })
  }

  const text = boxes.map((box) => box.text).join(' ').slice(0, MAX_TEXT_CHARS)
  return { text, boxes }
}

export function createOcrService({ executablePath, log, listLanguages } = {}) {
  const binary = String(executablePath || DEFAULT_EXECUTABLE_PATH)
  let cachedLanguages = null
  let languageListPromise = null
  let languageListFailed = false

  async function run(args, timeout, maxBuffer) {
    if (path.isAbsolute(binary) && !fs.existsSync(binary)) {
      const error = new Error(`Tesseract binary not found: ${binary}`)
      error.code = 'ENOENT'
      throw error
    }
    return execFileAsync(binary, args, {
      timeout,
      maxBuffer,
      windowsHide: true,
      encoding: 'utf8',
    })
  }

  async function availableLanguages() {
    if (cachedLanguages) return cachedLanguages
    if (!languageListPromise) languageListPromise = discoverLanguages()
    return languageListPromise
  }

  async function discoverLanguages() {
    if (typeof listLanguages === 'function') {
      try {
        cachedLanguages = normalizeLanguageList(await listLanguages())
      } catch (error) {
        languageListFailed = true
        cachedLanguages = []
        warn(log, '[phone] OCR language listing failed', error?.message || String(error))
      }
      return cachedLanguages
    }
    try {
      const { stdout } = await run(['--list-langs'], 10000, 2 * 1024 * 1024)
      cachedLanguages = normalizeLanguageList(
        String(stdout ?? '')
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^[A-Za-z0-9_+-]+$/.test(line)),
      )
      languageListFailed = cachedLanguages.length === 0
    } catch (error) {
      languageListFailed = true
      cachedLanguages = []
      warn(log, '[phone] OCR language listing failed', error?.message || String(error))
    }
    return cachedLanguages
  }

  async function recognize({ imagePath, language = 'eng', fallbackLanguage } = {}) {
    const requestedLanguage = String(language || 'eng')
    const available = await availableLanguages()
    let selectedLanguage = requestedLanguage
    let usedFallback = false

    if (!languageListFailed && !languagesSupported(requestedLanguage, available)) {
      const fallback = String(fallbackLanguage || '')
      if (fallback && languagesSupported(fallback, available)) {
        selectedLanguage = fallback
        usedFallback = true
      } else {
        return {
          status: 'language-unavailable',
          requestedLanguage,
          availableLanguages: available,
          text: '',
          boxes: [],
        }
      }
    }

    const target = String(imagePath || '')
    if (!target || !fs.existsSync(target)) {
      return {
        status: 'error',
        code: 'ocr-image-missing',
        message: `OCR image not found: ${target || '(empty path)'}`,
        text: '',
        boxes: [],
      }
    }

    try {
      const { stdout } = await run(
        [target, 'stdout', '-l', selectedLanguage, '--psm', '11', 'tsv'],
        30000,
        16 * 1024 * 1024,
      )
      const parsed = parseTesseractTsv(stdout)
      return {
        status: 'ok',
        language: selectedLanguage,
        requestedLanguage,
        text: parsed.text,
        boxes: parsed.boxes,
        usedFallback,
      }
    } catch (error) {
      const code =
        error?.code === 'ENOENT'
          ? 'ocr-binary-missing'
          : error?.killed || error?.code === 'ETIMEDOUT'
            ? 'ocr-timeout'
            : 'ocr-exec-failed'
      return {
        status: 'error',
        code,
        message: boundMessage(error?.message || error),
        text: '',
        boxes: [],
      }
    }
  }

  return { availableLanguages, recognize }
}

export default createOcrService
