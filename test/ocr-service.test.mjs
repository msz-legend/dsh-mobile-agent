import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createOcrService, parseTesseractTsv } from '../lib/ocr-service.js'

const TSV = [
  'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
  '1\t1\t0\t0\t0\t0\t0\t0\t640\t480\t0\t',
  '5\t1\t1\t1\t1\t0\t10\t20\t30\t12\t95.25\tHello',
  '5\t1\t1\t1\t1\t1\t50\t20\t20\t12\t29.9\tskipped',
  '5\t1\t1\t1\t1\t2\t80\t20\t40\t12\t88\tworld',
  '5\t1\t1\t1\t1\t3\t0\t0\t0\t0\t50\t',
  '',
].join('\n')

test('parseTesseractTsv keeps word-level boxes with confidence >= 30', () => {
  const parsed = parseTesseractTsv(TSV)
  assert.equal(parsed.text, 'Hello world')
  assert.equal(parsed.boxes.length, 2)
  assert.deepEqual(parsed.boxes[0], {
    text: 'Hello',
    left: 10,
    top: 20,
    width: 30,
    height: 12,
    confidence: 95.25,
  })
  assert.equal(parsed.boxes[1].text, 'world')
})

test('recognize reports language-unavailable when a requested language is not installed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ocr-test-'))
  const imagePath = path.join(dir, 'shot.png')
  fs.writeFileSync(imagePath, 'not-a-real-png')
  const service = createOcrService({
    executablePath: path.join(dir, 'missing-tesseract.exe'),
    listLanguages: async () => ['eng', 'osd'],
  })

  const result = await service.recognize({ imagePath, language: 'chi_sim+eng' })
  assert.equal(result.status, 'language-unavailable')
  assert.equal(result.requestedLanguage, 'chi_sim+eng')
  assert.deepEqual(result.availableLanguages, ['eng', 'osd'])
  assert.equal(result.text, '')
  assert.deepEqual(result.boxes, [])
})

test('availableLanguages normalizes injected lister output', async () => {
  const service = createOcrService({
    listLanguages: async () => ['ENG', 'eng', 'osd', ''],
  })
  assert.deepEqual(await service.availableLanguages(), ['eng', 'osd'])
})

test('concurrent language requests share one discovery and cache its result', async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const service = createOcrService({
    listLanguages: async () => {
      calls += 1
      await gate
      return ['ENG', 'eng']
    },
  })
  const first = service.availableLanguages()
  const second = service.availableLanguages()
  release()
  assert.deepEqual(await Promise.all([first, second]), [['eng'], ['eng']])
  assert.deepEqual(await service.availableLanguages(), ['eng'])
  assert.equal(calls, 1)
})
