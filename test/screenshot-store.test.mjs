import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createScreenshotStore } from '../lib/screenshot-store.js'

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg=='

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-screenshot-store-'))
}

test('save writes PNG, derives sha256/dimensions, and exposes a DSH attachment ref', async () => {
  const dir = tempDir()
  const calls = []
  const attachments = {
    async saveImages(images) {
      calls.push(images)
      return [{ id: 'att-1', name: images[0].name }]
    },
  }
  const store = createScreenshotStore({ storeDir: dir, attachments })
  const bytes = Buffer.from(TINY_PNG_BASE64, 'base64')
  const result = await store.save({
    instructionId: 'instr-1',
    imageData: TINY_PNG_BASE64,
    format: 'png',
  })
  const expectedSha = crypto.createHash('sha256').update(bytes).digest('hex')

  assert.equal(result.imageRef, `screenshot://${expectedSha}`)
  assert.equal(result.imageSha256, expectedSha)
  assert.equal(result.imageBytes, bytes.length)
  assert.equal(result.mimeType, 'image/png')
  assert.equal(result.width, 2)
  assert.equal(result.height, 2)
  assert.deepEqual(result.attachment, { id: 'att-1', name: 'instr-1.png' })
  assert.equal(calls.length, 1)
  assert.ok(calls[0][0].data instanceof Uint8Array)
  assert.equal(calls[0][0].mediaType, 'image/png')
  assert.equal(fs.readFileSync(result.imagePath).compare(bytes), 0)
})

test('save sanitizes instructionId and never creates a path-traversal file', async () => {
  const dir = tempDir()
  const store = createScreenshotStore({ storeDir: dir })
  const bytes = Buffer.from(TINY_PNG_BASE64, 'base64')
  const result = await store.save({
    instructionId: '../../evil/name',
    imageData: new Uint8Array(bytes),
    format: 'PNG',
  })

  const day = result.imagePath.split(path.sep).at(-2)
  const screenshotRoot = path.resolve(dir, 'screenshots', day)
  const relative = path.relative(screenshotRoot, result.imagePath)
  assert.ok(!relative.startsWith('..'))
  assert.ok(!path.isAbsolute(relative))
  assert.ok(!relative.includes('/') && !relative.includes('\\'))
  assert.match(path.basename(result.imagePath), /^name\.png$/)
  assert.ok(fs.existsSync(result.imagePath))
})

test('attachment save failure does not lose the screenshot file', async () => {
  const dir = tempDir()
  const store = createScreenshotStore({
    storeDir: dir,
    attachments: {
      async saveImages() {
        throw new Error('attachments unavailable')
      },
    },
  })
  const result = await store.save({
    instructionId: 'keep-file',
    imageData: Buffer.from(TINY_PNG_BASE64, 'base64'),
  })
  assert.equal(result.attachment, null)
  assert.ok(fs.existsSync(result.imagePath))
  assert.equal(JSON.parse(JSON.stringify(result)).imageRef, result.imageRef)
})
