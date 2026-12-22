// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 控制平面单测：帧编解码、幂等去重、超时、离线 fail-closed、重连回放。
// 不依赖真实 WS Server：用最小 mock WebSocket 直接 register 到 control-plane。
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { createControlPlane, encodeScreenshotFrame, decodeScreenshotFrame, parseTextFrame, encodeTextFrame } from '../lib/control-plane.js'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

/** mock WebSocket：readyState=1，send 记录到 sent 数组，emit('message') 模拟设备回传。 */
class MockWS extends EventEmitter {
  constructor() {
    super()
    this.readyState = 1
    this.sent = []
    this.closed = false
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.closed = true
    this.readyState = 3
    this.emit('close')
  }
}

function makePlane(config = {}) {
  const logs = []
  const plane = createControlPlane({
    config,
    log: (...parts) => logs.push(parts.join(' ')),
    pairing: { authenticate: () => ({ deviceId: 'dev_test' }) },
    hub: {},
  })
  return { plane, logs }
}

const instruction = (overrides = {}) => ({
  instructionId: 'ctl_1',
  sessionId: 'sess_1',
  action: 'tap',
  payload: { x: 10, y: 20 },
  timeoutMs: 200,
  issuedAt: Date.now(),
  ...overrides,
})

// 1) 帧编解码：JSON 文本帧 + 0x01 二进制截图帧（1字节类型 + 4字节大端id长度 + id + 图片）
await test('encodeTextFrame/parseTextFrame round-trip', async () => {
  const frame = { type: 'instruction', instructionId: 'ctl_text', action: 'tap' }
  assert.deepEqual(parseTextFrame(encodeTextFrame(frame)), frame)
  assert.equal(parseTextFrame('not-json'), null)
})

await test('encodeScreenshotFrame/decodeScreenshotFrame round-trip (big-endian length)', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02])
  const frame = encodeScreenshotFrame('ctl_png_1', png)
  assert.equal(frame[0], 0x01, '首字节为 0x01')
  assert.equal(frame.readUInt32BE(1), Buffer.byteLength('ctl_png_1'), '4字节大端 id 长度')
  assert.deepEqual(decodeScreenshotFrame(frame), {
    instructionId: 'ctl_png_1',
    imageData: png,
  })
  assert.equal(decodeScreenshotFrame(Buffer.from([0x01, 0x00])), null, '过短帧返回 null')
  assert.equal(decodeScreenshotFrame(Buffer.from([0x02, 0x00, 0x00, 0x00, 0x00])), null, '非 0x01 类型返回 null')
})

// 2) 指令下发 + 结果匹配
await test('execute sends instruction frame and resolves on matching result', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = plane.execute('dev_test', instruction())
  assert.equal(ws.sent.length, 1)
  const sent = parseTextFrame(ws.sent[0])
  assert.equal(sent.type, 'instruction')
  assert.equal(sent.instructionId, 'ctl_1')
  assert.equal(sent.action, 'tap')
  assert.equal(sent.deviceId, 'dev_test')
  ws.emit(
    'message',
    Buffer.from(
      JSON.stringify({
        type: 'result',
        instructionId: 'ctl_1',
        status: 'ok',
        data: { matchedNode: '设置' },
        finishedAt: 123,
      }),
    ),
  )
  const result = await pending
  assert.equal(result.status, 'ok')
  assert.deepEqual(result.data, { matchedNode: '设置' })
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 3) 幂等去重：同一 instructionId 的 execute 复用同一个 promise，只发一帧
await test('execute is idempotent by instructionId', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const first = plane.execute('dev_test', instruction({ instructionId: 'ctl_dup' }))
  const second = plane.execute('dev_test', instruction({ instructionId: 'ctl_dup' }))
  assert.equal(first, second, '复用同一个 Promise')
  assert.equal(ws.sent.length, 1, '只下发一次')
  assert.equal(plane.pendingCount(), 1)
  ws.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_dup', status: 'ok' }))
  assert.equal((await first).status, 'ok')
  plane.stop()
})

// 4) 超时：timeoutMs 到期返回 { status:'timeout' }
await test('execute times out with status timeout', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const result = await plane.execute('dev_test', instruction({ timeoutMs: 30 }))
  assert.equal(result.status, 'timeout')
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 5) 离线 fail-closed：无设备 / 设备离线都返回 device_offline
await test('execute fails closed when no device connected', async () => {
  const { plane } = makePlane()
  const result = await plane.execute('dev_missing', instruction())
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'device_offline')
})

await test('onDeviceOffline fails pending instructions closed', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = plane.execute('dev_test', instruction({ timeoutMs: 5000 }))
  assert.equal(plane.pendingCount(), 1)
  plane.onDeviceOffline('dev_test')
  const result = await pending
  assert.equal(result.status, 'error')
  assert.equal(result.error.code, 'device_offline')
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 6) 一设备一连接：新连接顶替旧连接（旧连接异步 close，不得误删新连接/误伤 pending）
await test('new connection replaces old one even when old close is async', async () => {
  const { plane } = makePlane()
  const old = new MockWS()
  plane.register('dev_test', old)
  // 让 close 事件异步触发，模拟真实 WebSocket：old.close() 返回后事件才到
  old.close = () => {
    old.closed = true
    old.readyState = 3
    queueMicrotask(() => old.emit('close'))
  }
  const fresh = new MockWS()
  plane.register('dev_test', fresh)
  await Promise.resolve() // 让旧连接的 close 事件先跑完
  assert.equal(old.closed, true, '旧连接被关闭')
  const pending = plane.execute('dev_test', instruction({ instructionId: 'ctl_replace', timeoutMs: 500 }))
  assert.equal(fresh.sent.length, 1, '指令走新连接')
  assert.equal(old.sent.length, 0)
  old.emit('close') // 再次人为触发旧连接 close，新连接与 pending 不受影响
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(plane.pendingCount(), 1, '旧连接 close 不影响新连接的 pending')
  fresh.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_replace', status: 'ok' }))
  assert.equal((await pending).status, 'ok')
  plane.stop()
})

// 7) 重连回放：pending 指令可通过 replayPending 重发，且带 _replay 标记
await test('replayPending re-sends pending instructions by instructionId', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = plane.execute('dev_test', instruction({ instructionId: 'ctl_replay', timeoutMs: 5000 }))
  const items = plane.replayPending('dev_test')
  assert.equal(items.length, 1)
  assert.equal(items[0].instructionId, 'ctl_replay')
  const replayed = []
  plane.replayPending('dev_test', (frame) => replayed.push(frame))
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].instructionId, 'ctl_replay')
  assert.equal(replayed[0]._replay, true)
  ws.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_replay', status: 'ok' }))
  assert.equal((await pending).status, 'ok')
  assert.equal(plane.replayPending('dev_test').length, 0, '已决指令不再回放')
  plane.stop()
})

// 8) 截图二进制帧回传：真实手机顺序 = 先 result(data.screenshotFollows=true) 再 0x01 帧
await test('screenshot: result(screenshotFollows) then binary frame resolves with image + format', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = plane.execute('dev_test', instruction({ instructionId: 'ctl_shot', action: 'screenshot' }))
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  // 手机先发文本 result 帧，声明截图二进制帧随后到达
  ws.emit(
    'message',
    JSON.stringify({
      type: 'result',
      instructionId: 'ctl_shot',
      status: 'ok',
      data: { width: 1080, height: 2400, format: 'jpeg', screenshotFollows: true },
      finishedAt: 456,
    }),
  )
  // result 帧本身不应提前 resolve：pending 仍保持
  assert.equal(plane.pendingCount(), 1, 'result 帧后仍等待二进制帧')
  // 手机再发二进制截图帧
  ws.emit('message', encodeScreenshotFrame('ctl_shot', png))
  const result = await pending
  assert.equal(result.status, 'ok')
  assert.equal(result.data.format, 'jpeg', 'format 来自 result 快照而非硬编码 png')
  assert.equal(result.data.width, 1080, 'result 中的其它 data 字段被保留')
  assert.deepEqual(result.data.screenshot, png)
  assert.equal(result.data.screenshotFollows, undefined, '控制标记不外泄')
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 8b) 截图兜底：result 声明有截图但二进制帧未到，兜底 resolve 且不挂死
await test('screenshot: missing binary frame falls back and resolves without image', async () => {
  const { plane } = makePlane({ screenshotFallbackMs: 30 })
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = plane.execute('dev_test', instruction({ instructionId: 'ctl_shot_fb', action: 'screenshot', timeoutMs: 5000 }))
  ws.emit(
    'message',
    JSON.stringify({
      type: 'result',
      instructionId: 'ctl_shot_fb',
      status: 'ok',
      data: { width: 720, screenshotFollows: true },
    }),
  )
  const result = await pending
  assert.equal(result.status, 'ok')
  assert.equal(result.data.screenshot, undefined)
  assert.equal(result.data.width, 720)
  assert.equal(result.data.screenshotFollows, undefined)
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 9) 结果状态白名单：非法 status 降级为 error
await test('result status is whitelisted to ok/error/cancelled/timeout', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const p1 = plane.execute('dev_test', instruction({ instructionId: 'ctl_bad', timeoutMs: 500 }))
  ws.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_bad', status: '<script>alert(1)</script>' }))
  assert.equal((await p1).status, 'error')

  const p2 = plane.execute('dev_test', instruction({ instructionId: 'ctl_cancel', timeoutMs: 500 }))
  ws.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_cancel', status: 'cancelled' }))
  assert.equal((await p2).status, 'cancelled')
  plane.stop()
})

// 10) 重连回放上限：按插入顺序最多回放 N 条，超出计入 capped，不重排非幂等动作。
await test('replayPending caps candidates by replayLimit and preserves insertion order', async () => {
  const { plane, logs } = makePlane({ replayLimit: 3, replayGraceMs: 0 })
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = []
  for (let i = 1; i <= 5; i += 1) {
    pending.push(plane.execute('dev_test', instruction({ instructionId: `ctl_cap_${i}`, timeoutMs: 10000 })))
  }
  assert.equal(plane.pendingCount(), 5)
  const items = plane.replayPending('dev_test')
  assert.deepEqual(items.map((entry) => entry.instructionId), ['ctl_cap_1', 'ctl_cap_2', 'ctl_cap_3'])
  const replayed = []
  plane.replayPending('dev_test', (frame) => replayed.push(frame))
  assert.deepEqual(replayed.map((frame) => frame.instructionId), ['ctl_cap_1', 'ctl_cap_2', 'ctl_cap_3'])
  assert.ok(replayed.every((frame) => frame._replay === true))
  assert.ok(logs.some((line) => line.includes('capped=2')), '日志包含 capped=2')
  for (const id of ['ctl_cap_1', 'ctl_cap_2', 'ctl_cap_3', 'ctl_cap_4', 'ctl_cap_5']) {
    ws.emit('message', JSON.stringify({ type: 'result', instructionId: id, status: 'ok' }))
  }
  assert.deepEqual((await Promise.all(pending)).map((result) => result.status), ['ok', 'ok', 'ok', 'ok', 'ok'])
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 11) 过期 pending：回放前按 timeoutMs + grace 清理，Promise 按 timeout 语义 settle。
await test('replayPending expires stale pending and settles it as timeout', async () => {
  const { plane, logs } = makePlane({ replayLimit: 8, replayGraceMs: 0 })
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const stale = plane.execute(
    'dev_test',
    instruction({ instructionId: 'ctl_stale', timeoutMs: 100, issuedAt: Date.now() - 60_000 }),
  )
  const fresh = plane.execute('dev_test', instruction({ instructionId: 'ctl_fresh', timeoutMs: 10000 }))
  assert.equal(plane.pendingCount(), 2)
  const items = plane.replayPending('dev_test')
  assert.deepEqual(items.map((entry) => entry.instructionId), ['ctl_fresh'])
  assert.equal(plane.pendingCount(), 1)
  assert.equal((await stale).status, 'timeout')
  assert.ok(logs.some((line) => line.includes('expired=1')), '日志包含 expired=1')
  ws.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_fresh', status: 'ok' }))
  assert.equal((await fresh).status, 'ok')
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

// 12) 单条 send 失败不中断后续回放，失败项仍保留在 pending 中等待下次重连。
await test('replayPending keeps sending after a send error', async () => {
  const { plane, logs } = makePlane({ replayLimit: 8, replayGraceMs: 0 })
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const pending = []
  for (let i = 1; i <= 3; i += 1) {
    pending.push(plane.execute('dev_test', instruction({ instructionId: `ctl_err_${i}`, timeoutMs: 10000 })))
  }
  const replayed = []
  plane.replayPending('dev_test', (frame) => {
    if (frame.instructionId === 'ctl_err_1') throw new Error('send boom')
    replayed.push(frame.instructionId)
  })
  assert.deepEqual(replayed, ['ctl_err_2', 'ctl_err_3'])
  assert.equal(plane.pendingCount(), 3, '失败项未被直接 settle')
  assert.ok(logs.some((line) => line.includes('skipped=1')), '日志包含 skipped=1')
  for (let i = 1; i <= 3; i += 1) {
    ws.emit('message', JSON.stringify({ type: 'result', instructionId: `ctl_err_${i}`, status: 'ok' }))
  }
  assert.deepEqual((await Promise.all(pending)).map((result) => result.status), ['ok', 'ok', 'ok'])
  plane.stop()
})

// C) channels_changed 广播：按在线设备下发、离线不计入，帧体无 payload（手机重拉幂等）
await test('channelsChanged broadcasts frame to online devices only', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  assert.equal(plane.channelsChanged(), 1)
  assert.equal(ws.sent.length, 1)
  const frame = parseTextFrame(ws.sent[0])
  assert.equal(frame.type, 'channels_changed')
  assert.equal(frame.base, undefined, '广播不携带目标 base，由手机重拉后自选')
  plane.disconnectDevice('dev_test')
  assert.equal(plane.channelsChanged(), 0, '设备离线时不下发')
  plane.stop()
})

// N1) notify 帧：会话完成/澄清/审批直连 App —— 带单调 seq、按在线设备下发、未在线不发、空标题不发
await test('notifyPhone sends notify frame only to online devices with increasing seq', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  assert.equal(
    plane.notifyPhone({ kind: 'session', title: '任务完成', body: '第 1 轮已完成', sessionId: 'sess_1', notificationId: 42 }),
    1,
  )
  assert.equal(ws.sent.length, 1)
  const frame = parseTextFrame(ws.sent[0])
  assert.equal(frame.type, 'notify')
  assert.equal(frame.kind, 'session')
  assert.equal(frame.title, '任务完成')
  assert.equal(frame.body, '第 1 轮已完成')
  assert.equal(frame.notificationId, 42)
  assert.equal(frame.ongoing, false)
  assert.equal(typeof frame.seq, 'number')
  assert.equal(plane.notifyPhone({ kind: 'approval', title: '审批', body: '等待审批', ongoing: true, timeoutMs: 5000 }), 1)
  const second = parseTextFrame(ws.sent[1])
  assert.ok(second.seq > frame.seq, 'seq 必须单调递增供手机端去重')
  assert.equal(second.ongoing, true)
  assert.equal(second.timeoutMs, 5000)
  // 标题/正文为空不得下发（避免通知栏出现空卡片）
  assert.equal(plane.notifyPhone({ title: ' ', body: 'x' }), 0)
  plane.disconnectDevice('dev_test')
  assert.equal(plane.notifyPhone({ title: '任务完成', body: 'x' }), 0, '设备离线时不下发')
})

// N2) notifyPhoneReliable：离线入队、重连冲刷、同槽后到覆盖、空通知不入队（C 场景 2060 丢失回归）
await test('notifyPhoneReliable queues while offline and flushes on reconnect', async () => {
  const { plane, logs } = makePlane()
  assert.equal(plane.notifyPhoneReliable({ kind: 'system', title: '隧道已恢复', body: '已自动启动', notificationId: 2060 }), 0)
  assert.ok(logs.some((l) => l.includes('2060 queued for reconnect')), '离线通知应入重连队列')
  assert.equal(plane.notifyPhoneReliable({ title: ' ', body: 'x', notificationId: 2061 }), 0)
  assert.ok(!logs.some((l) => l.includes('2061 queued')), '空通知不得入队')
  // 同 notificationId 后到覆盖先到（Android 同槽替换，服务器只留最新一条）
  assert.equal(plane.notifyPhoneReliable({ kind: 'system', title: '隧道已恢复(2)', body: '仍正常', notificationId: 2060 }), 0)
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const notifies = ws.sent.map((f) => parseTextFrame(f)).filter((f) => f && f.type === 'notify')
  assert.equal(notifies.length, 1, '同槽通知只重放一条')
  assert.equal(notifies[0].title, '隧道已恢复(2)')
  assert.equal(notifies[0].notificationId, 2060)
  // 冲刷后队列清空：其他设备后连上不再重复收
  const ws2 = new MockWS()
  plane.register('dev_other', ws2)
  assert.equal(ws2.sent.filter((f) => parseTextFrame(f)?.type === 'notify').length, 0)
  plane.stop()
})


// N3) C-32：审批超时结算统一走 2101 槽，但不同会话的离线通知不得互相覆盖（键=槽号+会话）。
await test('notifyPhoneReliable keeps same-slot notices for different sessions', async () => {
  const { plane } = makePlane()
  assert.equal(
    plane.notifyPhoneReliable({ kind: 'system', title: '审批已超时自动放行', body: 'a', sessionId: 'sess_a', notificationId: 2101 }),
    0,
  )
  assert.equal(
    plane.notifyPhoneReliable({ kind: 'system', title: '审批已超时自动拒绝', body: 'b', sessionId: 'sess_b', notificationId: 2101 }),
    0,
  )
  const ws = new MockWS()
  plane.register('dev_test', ws)
  const notifies = ws.sent.map((f) => parseTextFrame(f)).filter((f) => f && f.type === 'notify')
  assert.deepEqual(
    notifies.map((n) => n.sessionId).sort(),
    ['sess_a', 'sess_b'],
    '不同会话的同槽通知应各留一条，不能只剩最后一条',
  )
  assert.ok(notifies.every((n) => n.notificationId === 2101))
  plane.stop()
})

// N2) 手机上行 ping 必须回 pong —— 手机端连续 2 次收不到 pong 就自行断线重连，
//     服务端不回会导致连接每 ~40s 被掐断一次，指令落在重连空窗里。
await test('device ping is answered with pong', async () => {
  const { plane } = makePlane()
  const ws = new MockWS()
  plane.register('dev_test', ws)
  ws.sent.length = 0
  ws.emit('message', JSON.stringify({ type: 'ping' }))
  assert.equal(ws.sent.length, 1, 'ping 必须得到一条回帧')
  assert.equal(parseTextFrame(ws.sent[0]).type, 'pong')
  // pong 不得被当成指令结果，也不得污染 pending
  assert.equal(plane.pendingCount(), 0)
  plane.stop()
})

await test('heartbeat tolerates a delayed pong and fails pending on a dead transport', async () => {
  const { plane } = makePlane({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 300 })
  const ws = new MockWS()
  ws.terminate = () => ws.close()
  plane.register('dev_test', ws)
  plane.start()
  const pending = plane.execute('dev_test', instruction({ timeoutMs: 3000 }))
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(ws.closed, false, 'one missed interval is not enough to disconnect')
  ws.emit('message', JSON.stringify({ type: 'pong' }))
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(ws.closed, false, 'pong resets the deadline')
  const result = await pending
  assert.equal(result.error.code, 'device_offline')
  assert.equal(ws.closed, true)
  plane.stop()
})

await test('replaced connection cannot settle pending or refresh the new heartbeat', async () => {
  const { plane } = makePlane({ heartbeatIntervalMs: 100, heartbeatTimeoutMs: 300 })
  const old = new MockWS()
  old.close = () => { old.closed = true }
  plane.register('dev_test', old)
  const pending = plane.execute('dev_test', instruction({ timeoutMs: 3000 }))
  const fresh = new MockWS()
  fresh.terminate = () => fresh.close()
  plane.register('dev_test', fresh)
  plane.start()
  old.emit('message', JSON.stringify({ type: 'result', instructionId: 'ctl_1', status: 'ok' }))
  assert.equal(plane.pendingCount(), 1)
  const spam = setInterval(() => old.emit('message', JSON.stringify({ type: 'pong' })), 50)
  const result = await pending
  clearInterval(spam)
  assert.equal(result.error.code, 'device_offline')
  assert.equal(fresh.closed, true)
  plane.stop()
})

console.log(`\n${passed} checks passed`)
