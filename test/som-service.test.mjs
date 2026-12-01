import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { PNG } from 'pngjs'
import { collectUiMarks, dedupeMarks, createSomService } from '../lib/som-service.js'

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg=='

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-som-test-'))
}

function tinyPngPath(dir) {
  const imagePath = path.join(dir, 'shot.png')
  fs.writeFileSync(imagePath, Buffer.from(TINY_PNG_BASE64, 'base64'))
  return imagePath
}

test('collectUiMarks traverses multiple roots and keeps only labeled bounds', () => {
  const marks = collectUiMarks([
    {
      bounds: [0, 0, 10, 20],
      resourceId: 'com.example::title',
      children: [
        { bounds: [1, 1, 9, 9], text: '保存', children: [] },
        { bounds: [0, 0, 0, 0], text: 'ignored' },
        { bounds: [2, 2, 8, 8], class: '' },
      ],
    },
    { bounds: [20, 20, 40, 60], description: 'Send button' },
  ])

  assert.deepEqual(marks.map((mark) => mark.text), ['com.example::title', '保存', 'Send button'])
  assert.deepEqual(marks[0].box, [0, 0, 10, 20])
  assert.ok(marks.every((mark) => mark.source === 'ui'))
})

test('dedupeMarks drops boxes overlapping more than 80 percent IoU', () => {
  const deduped = dedupeMarks([
    { box: [0, 0, 10, 10], text: 'a', source: 'ocr' },
    { box: [0, 0, 9, 10], text: 'b', source: 'ui' },
    { box: [50, 50, 60, 60], text: 'c', source: 'ui' },
  ])
  assert.deepEqual(deduped.map((mark) => mark.text), ['a', 'c'])
})

test('annotate writes an annotated PNG with numeric marks', async () => {
  const dir = tempDir()
  const imagePath = tinyPngPath(dir)
  const bytes = fs.readFileSync(imagePath)
  const sha = crypto.createHash('sha256').update(bytes).digest('hex')
  const service = createSomService({ storeDir: dir })

  const result = await service.annotate({
    screenshot: {
      imagePath,
      imageSha256: sha,
      mimeType: 'image/png',
      width: 2,
      height: 2,
    },
    ocr: {
      status: 'ok',
      boxes: [{ text: 'Hi', left: 0, top: 0, width: 2, height: 2, confidence: 90 }],
    },
    uiTree: { bounds: [0, 0, 2, 2], text: 'Hi' },
    marksLimit: 10,
  })

  assert.equal(result.status, 'ok')
  assert.equal(result.imageRef, `som://${sha}`)
  assert.equal(result.marks.length, 1)
  assert.equal(result.marks[0].id, 1)
  assert.equal(result.marks[0].source, 'ocr')
  assert.deepEqual(result.marks[0].box, [0, 0, 2, 2])
  assert.ok(result.annotatedBytes > 0)
  assert.ok(fs.existsSync(result.imagePath))
  const annotated = PNG.sync.read(fs.readFileSync(result.imagePath))
  assert.equal(annotated.width, 2)
  assert.equal(annotated.height, 2)
})

test('annotate rejects JPEG screenshots without throwing', async () => {
  const service = createSomService({ storeDir: tempDir() })
  const result = await service.annotate({
    screenshot: { imagePath: 'shot.jpg', mimeType: 'image/jpeg' },
  })
  assert.equal(result.status, 'unsupported-format')
  assert.match(result.reason, /PNG/)
})
