import test from 'node:test'
import assert from 'node:assert/strict'
import { createPhoneControlTool } from '../index.js'

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGUlEQVR4AQXBAQ0AAAzDIJbcv+UeRNJNwgM+/wYAjSzeDQAAAABJRU5ErkJggg=='

function harness(overrides = {}) {
  const instructions = []
  const calls = { screenshotSave: 0, ocr: 0, som: 0 }
  const bridge = {
    async requestDeviceApproval() {
      return 'allowed-once'
    },
  }
  const controlPlane = {
    async execute(deviceId, instruction) {
      instructions.push(instruction)
      return {
        status: 'ok',
        data: {
          status: 'ok',
          action: 'observe',
          tree: overrides.tree ?? { children: [{ text: 'OK' }] },
          packageName: overrides.packageName,
          truncated: false,
          nodeCount: 1,
          format: 'png',
          screenshot: Buffer.from(TINY_PNG_BASE64, 'base64'),
        },
      }
    },
  }
  const screenshotStore = {
    async save({ imageData, instructionId }) {
      calls.screenshotSave += 1
      assert.ok(Buffer.isBuffer(imageData))
      return {
        imageRef: 'screenshot://deadbeef',
        imagePath: '/tmp/observation/deadbeef.png',
        imageSha256: 'deadbeef',
        imageBytes: imageData.length,
        mimeType: 'image/png',
        width: 2,
        height: 2,
        attachment: { id: 'att-observation', name: `${instructionId}.png` },
      }
    },
  }
  const ocrService = {
    async availableLanguages() {
      return ['eng']
    },
    async recognize({ imagePath, language, fallbackLanguage }) {
      calls.ocr += 1
      return {
        status: 'ok',
        language,
        requestedLanguage: language,
        usedFallback: Boolean(fallbackLanguage && language !== fallbackLanguage),
        text: 'OK',
        boxes: [{ text: 'OK', left: 0, top: 0, width: 2, height: 2, confidence: 90 }],
      }
    },
  }
  const somService = {
    async annotate() {
      calls.som += 1
      return {
        status: 'ok',
        imageRef: 'som://deadbeef',
        imagePath: '/tmp/observation/deadbeef-som.png',
        marks: [{ id: 1, box: [0, 0, 2, 2], text: 'OK', source: 'ocr' }],
        annotatedBytes: 100,
      }
    },
  }
  const tool = createPhoneControlTool({
    bridge,
    controlPlane,
    screenshotStore,
    ocrService,
    somService,
  })
  return { tool, instructions, calls }
}

test('observe strips raw screenshot bytes and returns imageRef + OCR + SoM', async () => {
  const { tool, instructions } = harness()
  const result = await tool.invoke({ action: 'observe', payload: { withOcr: true, withSom: true } }, { sessionId: 'session-1' })

  assert.equal(result.status, 'ok')
  assert.equal('screenshot' in result.data, false)
  assert.equal(result.data.imageRef, 'screenshot://deadbeef')
  assert.equal(result.data.imageSha256, 'deadbeef')
  assert.equal(result.data.attachment.id, 'att-observation')
  assert.equal(result.data.ocr.status, 'ok')
  assert.equal(result.data.ocr.language, 'eng')
  assert.equal(result.data.som.status, 'ok')
  assert.deepEqual(result.data.tree, { children: [{ text: 'OK' }] })
  assert.equal(result.data.truncated, false)
  assert.equal(result.data.nodeCount, 1)
  assert.equal(instructions[0].payload.format, 'png')

  const serialized = JSON.stringify(result)
  assert.ok(!serialized.includes(TINY_PNG_BASE64))
  assert.ok(!serialized.includes('"screenshot"'))
})

test('observe defaults to no OCR or SoM but supports explicit opt-in', async () => {
  const { tool, calls } = harness()
  const result = await tool.invoke({ action: 'observe', payload: {} }, { sessionId: 'default-light' })
  assert.equal(result.status, 'ok')
  assert.equal(calls.screenshotSave, 1)
  assert.equal(calls.ocr, 0)
  assert.equal(calls.som, 0)
  assert.equal(result.data.ocr.status, 'skipped')
  assert.equal(result.data.som.status, 'skipped')
})

test('observe keeps an explicitly requested jpeg format', async () => {
  const { tool, instructions } = harness()
  await tool.invoke({ action: 'observe', payload: { format: 'jpeg' } }, { sessionId: 'session-2' })
  assert.equal(instructions[0].payload.format, 'jpeg')
})

test('observe blocks C2 package or visible page text before any image persistence', async () => {
  const scenarios = [
    {
      name: 'blocked package',
      packageName: 'com.tencent.mm',
      tree: { children: [{ text: 'OK' }] },
      reason: 'c2-blocked-package',
    },
    {
      name: 'blocked visible text',
      packageName: 'com.example.browser',
      tree: { children: [{ text: '请输入支付密码' }] },
      reason: 'c2-blocked-keyword',
    },
  ]

  for (const scenario of scenarios) {
    const { tool, calls } = harness(scenario)
    const result = await tool.invoke({ action: 'observe', payload: {} }, { sessionId: `c2-${scenario.name}` })

    assert.equal(result.status, 'c2-blocked', scenario.name)
    assert.equal(result.data.status, 'c2-blocked', scenario.name)
    assert.equal(result.data.c2Blocked, true, scenario.name)
    assert.equal(result.data.c2.reason, scenario.reason, scenario.name)
    assert.equal(result.data.blockedReason, `c2-blocked:${scenario.reason}`, scenario.name)
    assert.equal('screenshot' in result.data, false, scenario.name)
    assert.equal('imageRef' in result.data, false, scenario.name)
    assert.equal('attachment' in result.data, false, scenario.name)
    assert.equal('ocr' in result.data, false, scenario.name)
    assert.equal('som' in result.data, false, scenario.name)
    assert.deepEqual(result.data.tree, scenario.tree, scenario.name)
    assert.equal(calls.screenshotSave, 0, scenario.name)
    assert.equal(calls.ocr, 0, scenario.name)
    assert.equal(calls.som, 0, scenario.name)
    assert.ok(!JSON.stringify(result).includes(TINY_PNG_BASE64), scenario.name)
  }
})
