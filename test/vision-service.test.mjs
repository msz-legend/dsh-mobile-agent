import test from 'node:test'
import assert from 'node:assert/strict'
import { createVisionService, parseVisionBBox } from '../lib/vision-service.js'

const reply = (content) => ({
  ok: true,
  status: 200,
  json: async () => ({ choices: [{ message: { content } }] }),
})

test('VS1 parseVisionBBox bbox / point / reject', () => {
  assert.deepEqual(parseVisionBBox('{"bbox":[100,200,300,400]}'), { bbox: [100, 200, 300, 400] })
  assert.deepEqual(parseVisionBBox('```json\n{"x":500,"y":600}\n```'), { x: 500, y: 600 })
  assert.equal(parseVisionBBox('no json here'), null)
  assert.equal(parseVisionBBox('{"bbox":[1,2,3]}'), null)
})

test('VS2 locate bbox → screen point via 0-1000 scale', async () => {
  let sentBody
  const fetchImpl = async (url, opts) => {
    sentBody = JSON.parse(opts.body)
    return reply('{"bbox":[500,908,930,958]}')
  }
  const svc = createVisionService({ fetchImpl })
  const r = await svc.locateInScreenshot({ image: Buffer.from([1, 2, 3]), target: '允许', width: 1080, height: 2280 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.bbox, [500, 908, 930, 958])
  // x=(500+930)/2/1000*1080=772, y=(908+958)/2/1000*2280=2127
  assert.equal(r.point.x, 772)
  assert.equal(r.point.y, 2127)
  assert.equal(sentBody.model, 'uuapi/gpt-6.1-terra')
  assert.equal(sentBody.messages[0].content[1].type, 'image_url')
})

test('VS3 stale context → not ok', async () => {
  const svc = createVisionService({ fetchImpl: async () => reply('{"bbox":[100,100,200,200]}') })
  const r = await svc.locateInScreenshot({
    image: 'AAAA', target: 'x', width: 1080, height: 2280,
    captureContext: { windowId: 'a', pixelWidth: 1080, pixelHeight: 2280 },
    currentContext: { windowId: 'b', pixelWidth: 1080, pixelHeight: 2280 },
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'window-changed-reshoot-required')
})

test('VS4 invalid input / vlm no bbox / http error', async () => {
  const svc1 = createVisionService({ fetchImpl: async () => reply('just text') })
  assert.equal((await svc1.locateInScreenshot({ image: 'AAAA', target: 'x', width: 1080, height: 2280 })).reason, 'vlm-no-bbox')
  const svc2 = createVisionService({ fetchImpl: async () => ({ ok: false, status: 500 }) })
  assert.equal((await svc2.locateInScreenshot({ image: 'AAAA', target: 'x', width: 1080, height: 2280 })).reason, 'vlm-http-500')
  assert.equal((await svc2.locateInScreenshot({ image: null, target: 'x', width: 1080, height: 2280 })).reason, 'invalid-input')
})

test('VS5 accepts base64 string and point output', async () => {
  const svc = createVisionService({ fetchImpl: async () => reply('{"x":500,"y":1000}') })
  const r = await svc.locateInScreenshot({ image: 'QUJD', target: 'x', width: 1000, height: 2000 })
  assert.equal(r.ok, true)
  assert.deepEqual(r.point, { x: 500, y: 2000 })
  assert.equal(r.bbox, null)
})
