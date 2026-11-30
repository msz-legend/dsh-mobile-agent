// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import { createVisionService, parseVisionBBox } from '../lib/vision-service.js'

// callModel mock：返回 DSH 视觉模型应以文本形式给出的 JSON bbox。
const call = (content) => async () => ({ text: content })

test('VS1 parseVisionBBox bbox / point / reject', () => {
  assert.deepEqual(parseVisionBBox('{"bbox":[100,200,300,400]}'), { bbox: [100, 200, 300, 400] })
  assert.deepEqual(parseVisionBBox('```json\n{"x":500,"y":600}\n```'), { x: 500, y: 600 })
  assert.equal(parseVisionBBox('no json here'), null)
  assert.equal(parseVisionBBox('{"bbox":[1,2,3]}'), null)
})

test('VS2 locate bbox → screen point via 0-1000 scale; callModel receives prompt+image', async () => {
  let sent
  const callModel = async (q) => {
    sent = q
    return { text: '{"bbox":[500,908,930,958]}' }
  }
  const svc = createVisionService({ callModel })
  const r = await svc.locateInScreenshot({
    image: Buffer.from([1, 2, 3]), target: '允许', width: 1080, height: 2280,
    mimeType: 'image/jpeg', selection: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.bbox, [500, 908, 930, 958])
  // x=(500+930)/2/1000*1080=772, y=(908+933)/2/1000*2280=2127
  assert.equal(r.point.x, 772)
  assert.equal(r.point.y, 2127)
  assert.match(sent.prompt, /0-1000/)
  assert.match(sent.prompt, /允许/)
  assert.equal(sent.mimeType, 'image/jpeg')
  assert.deepEqual(sent.selection, { provider: 'deepseek-official', model: 'deepseek-v4-flash' })
})

test('VS3 stale context → not ok', async () => {
  const svc = createVisionService({ callModel: call('{"bbox":[100,100,200,200]}') })
  const r = await svc.locateInScreenshot({
    image: 'AAAA', target: 'x', width: 1080, height: 2280,
    captureContext: { windowId: 'a', pixelWidth: 1080, pixelHeight: 2280 },
    currentContext: { windowId: 'b', pixelWidth: 1080, pixelHeight: 2280 },
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'window-changed-reshoot-required')
})

test('VS4 invalid input / vlm no bbox / no callModel / coded error passthrough', async () => {
  const svc1 = createVisionService({ callModel: call('just text') })
  assert.equal((await svc1.locateInScreenshot({ image: 'AAAA', target: 'x', width: 1080, height: 2280 })).reason, 'vlm-no-bbox')
  const svc2 = createVisionService({})
  assert.equal((await svc2.locateInScreenshot({ image: 'AAAA', target: 'x', width: 1080, height: 2280 })).reason, 'vision-no-model-call')
  assert.equal((await svc2.locateInScreenshot({ image: null, target: 'x', width: 1080, height: 2280 })).reason, 'invalid-input')
  const svc3 = createVisionService({ callModel: async () => { throw Object.assign(new Error('no vision'), { code: 'model-not-vision' }) } })
  const r3 = await svc3.locateInScreenshot({ image: 'AAAA', target: 'x', width: 1080, height: 2280 })
  assert.equal(r3.reason, 'model-not-vision')
})

test('VS5 accepts base64 string and point output', async () => {
  const svc = createVisionService({ callModel: call('{"x":500,"y":1000}') })
  const r = await svc.locateInScreenshot({ image: 'QUJD', target: 'x', width: 1000, height: 2000 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.point, { x: 500, y: 2000 })
  assert.equal(r.bbox, null)
})
