// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * C-6：网关日志落盘行为测试。
 * 覆盖：追加写、轮转保留份数、tail 最近 N 行、队列不阻塞调用方。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createGatewayLog } from '../lib/gateway-log.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dmb-glog-'))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

const run = async () => {
  await test('append 写入并带 ISO 时间戳', async () => {
    const dir = path.join(tmpRoot, 'a')
    const g = createGatewayLog({ dir })
    g.append(['edge listening on 127.0.0.1:8787'])
    let lines = []
    for (let i = 0; i < 40 && lines.length === 0; i += 1) {
      await sleep(25)
      lines = await g.tail(200)
    }
    assert.equal(lines.length, 1)
    assert.match(lines[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z edge listening on/)
    assert.ok(fs.existsSync(path.join(dir, 'logs', 'bridge.log')))
  })

  await test('tail 只返回最近 N 行', async () => {
    const dir = path.join(tmpRoot, 'b')
    const g = createGatewayLog({ dir })
    for (let i = 0; i < 50; i += 1) g.append([`line-${i}`])
    let tail200 = []
    for (let i = 0; i < 80 && tail200.length < 50; i += 1) {
      await sleep(25)
      tail200 = await g.tail(200)
    }
    assert.equal(tail200.length, 50)
    const tail10 = await g.tail(10)
    assert.equal(tail10.length, 10)
    assert.match(tail10[0], /line-40/)
    assert.match(tail10.at(-1), /line-49/)
    const gMissing = createGatewayLog({ dir: path.join(tmpRoot, 'missing') })
    assert.deepEqual(await gMissing.tail(5), [], '文件不存在时返回空数组')
  })

  await test('超过 maxBytes 轮转，保留 keep 份历史', async () => {
    const dir = path.join(tmpRoot, 'c')
    const g = createGatewayLog({ dir, maxBytes: 512, keep: 3 })
    // 每条 ~60 字节，写入足够多触发多次轮转
    for (let i = 0; i < 200; i += 1) g.append([`rotation-probe-${i}-${'x'.repeat(40)}`])
    let current = []
    for (let i = 0; i < 200 && !current.some((line) => line.includes('rotation-probe-199-')); i += 1) {
      await sleep(25)
      current = await g.tail(5)
    }
    const logsDir = path.join(dir, 'logs')
    const names = fs.readdirSync(logsDir).sort()
    assert.ok(names.includes('bridge.log'), names.join(','))
    assert.ok(names.includes('bridge.log.1'), '至少一轮转')
    assert.ok(!names.includes('bridge.log.4'), '不超过 keep=3 份历史')
    // 当前文件应小于阈值 + 最后一批写入
    assert.match(current.at(-1), /rotation-probe-199/)
  })

  await test('append 永不抛错（队列上限防膨胀）', async () => {
    const dir = path.join(tmpRoot, 'd')
    const g = createGatewayLog({ dir })
    for (let i = 0; i < 3000; i += 1) {
      g.append([`flood-${i}`])
    }
    assert.ok(g.status().queued <= 2000, '队列有上限')
  })

  await test('C-35 flush 等待队列排空，返回后日志已全部落盘', async () => {
    const dir = path.join(tmpRoot, 'e')
    const g = createGatewayLog({ dir })
    for (let i = 0; i < 30; i += 1) g.append([`flush-probe-${i}`])
    await g.flush()
    const lines = await g.tail(200)
    assert.equal(lines.length, 30, 'flush 返回时 30 条都必须已经写入磁盘')
    assert.match(lines.at(-1), /flush-probe-29/)
    // 空队列上 flush 立即返回、不抛错
    await g.flush()
  })
}

try {
  await run()
  console.log(`\n${passed} checks passed`)
} finally {
  await sleep(100)
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
