// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/shell-daemon.js 行为测试：
 *   1. 分帧（encode/decode）与 Kotlin FrameParser 的字节级契约；
 *   2. rpc() 对真 TCP 服务端的成功 / 错误信封 / 超时 / 不可达四条路径；
 *   3. 生命周期函数对 adb / gradle 的命令序列（fake exec 逐条断言）；
 *   4. ensureShellDaemon 的编排与 stop() 的清理顺序。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DAEMON_MAIN_CLASS,
  DEFAULT_DAEMON_PORT,
  DaemonError,
  REMOTE_JAR_PATH,
  assertJar,
  buildDaemonJar,
  decodeFrames,
  encodeFrame,
  ensureShellDaemon,
  forwardPort,
  jarPathFor,
  pushDaemonJar,
  removeForward,
  rpc,
  startDaemon,
  stopDaemon,
  waitForDaemon,
} from '../lib/shell-daemon.js'

/** 造一个记录调用、按队列返回结果的 fake exec。 */
function makeExec(results = []) {
  const calls = []
  const queue = [...results]
  const exec = async (command, args, options) => {
    calls.push({ command, args, options })
    return queue.length > 0 ? queue.shift() : { code: 0, stdout: '', stderr: '' }
  }
  return { exec, calls, push: (...items) => queue.push(...items) }
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const fail = (code, stderr = '') => ({ code, stdout: '', stderr })

/** 起一个只回一帧的最小守护端。 */
async function startFakeDaemon(handler) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        const reply = handler(frame)
        if (reply) socket.write(encodeFrame(reply))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

// ---------- 1. 分帧 ----------

test('encodeFrame/decodeFrames：往返一致且半包安全', () => {
  const request = { jsonrpc: '2.0', id: 1, method: 'ping' }
  const framed = encodeFrame(request)
  assert.equal(framed.readUInt32BE(0), framed.length - 4)

  const whole = decodeFrames(framed)
  assert.deepEqual(whole.frames, [request])
  assert.equal(whole.rest.length, 0)

  const partial = decodeFrames(framed.subarray(0, framed.length - 3))
  assert.equal(partial.frames.length, 0)
  assert.equal(partial.rest.length, framed.length - 3)

  const concatenated = decodeFrames(Buffer.concat([framed, framed]))
  assert.equal(concatenated.frames.length, 2)
  assert.deepEqual(concatenated.frames[1], request)
})

test('decodeFrames：超限帧抛 DaemonError(frame)', () => {
  const header = Buffer.alloc(4)
  header.writeUInt32BE(9 * 1024 * 1024, 0)
  assert.throws(
    () => decodeFrames(header),
    (error) => error instanceof DaemonError && error.step === 'frame' && /9/.test(error.message),
  )
})

// ---------- 2. rpc ----------

test('rpc：成功返回 result', async () => {
  const daemon = await startFakeDaemon((frame) => ({ jsonrpc: '2.0', id: frame.id, result: { proto: 1 } }))
  try {
    const result = await rpc(daemon.port, 'ping', undefined, { timeoutMs: 2000 })
    assert.deepEqual(result, { proto: 1 })
  } finally {
    daemon.server.close()
  }
})

test('rpc：错误信封抛 DaemonError(rpc) 并保留 code', async () => {
  const daemon = await startFakeDaemon((frame) => ({
    jsonrpc: '2.0',
    id: frame.id,
    error: { code: -32601, message: 'method_not_found' },
  }))
  try {
    await assert.rejects(rpc(daemon.port, 'nope', undefined, { timeoutMs: 2000 }), (error) => {
      assert.ok(error instanceof DaemonError)
      assert.equal(error.step, 'rpc')
      assert.equal(error.detail.code, -32601)
      return true
    })
  } finally {
    daemon.server.close()
  }
})

test('rpc：服务端不回包则超时', async () => {
  const daemon = await startFakeDaemon(() => null)
  try {
    await assert.rejects(
      rpc(daemon.port, 'ping', undefined, { timeoutMs: 80 }),
      (error) => error instanceof DaemonError && error.step === 'timeout',
    )
  } finally {
    daemon.server.close()
  }
})

test('rpc：端口无人监听抛 DaemonError(connect)', async () => {
  const daemon = await startFakeDaemon(() => null)
  const port = daemon.port
  await new Promise((resolve) => daemon.server.close(resolve))
  await assert.rejects(
    rpc(port, 'ping', undefined, { timeoutMs: 500 }),
    (error) => error instanceof DaemonError && error.step === 'connect',
  )
})

// ---------- 3. 生命周期命令 ----------

test('jarPathFor：指向 gradle 产物', () => {
  const p = jarPathFor('C:\\proj\\android')
  assert.ok(p.endsWith(path.join('app', 'build', 'outputs', 'shell-daemon', 'dsh-shell-daemon.jar')))
})

test('assertJar：缺失抛 DaemonError(jar) 并给出构建命令', () => {
  assert.throws(
    () => assertJar(path.join(os.tmpdir(), 'dsh-missing-' + Date.now() + '.jar')),
    (error) => error instanceof DaemonError && error.step === 'jar' && /shellDaemonJar/.test(error.message),
  )
})

test('pushDaemonJar：命令序列包含 -s / push / 远端路径', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-jar-'))
  const jarPath = path.join(dir, 'dsh-shell-daemon.jar')
  writeFileSync(jarPath, Buffer.from('PK fake'))
  const fake = makeExec([ok()])
  const result = await pushDaemonJar({ adb: 'adb', serial: 'S1', jarPath, exec: fake.exec })

  assert.deepEqual(fake.calls[0].args, ['-s', 'S1', 'push', jarPath, REMOTE_JAR_PATH])
  assert.equal(result.remote, REMOTE_JAR_PATH)
  assert.equal(result.bytes, 7)
})

test('startDaemon：脚本走 app_process + CLASSPATH + 端口', async () => {
  const fake = makeExec([ok()])
  await startDaemon({ adb: 'adb', serial: 'S1', port: 43111, exec: fake.exec })

  const script = fake.calls[0].args.at(-1)
  assert.deepEqual(fake.calls[0].args.slice(0, 3), ['-s', 'S1', 'shell'])
  assert.match(script, new RegExp('CLASSPATH=' + REMOTE_JAR_PATH))
  assert.match(script, /app_process \/system\/bin/)
  assert.ok(script.includes(DAEMON_MAIN_CLASS))
  assert.match(script, /--port 43111/)
})

test('startDaemon：SecurityException 抛 DaemonError(start)', async () => {
  const fake = makeExec([fail(1, 'java.lang.SecurityException: nope')])
  await assert.rejects(
    startDaemon({ adb: 'adb', serial: 'S1', exec: fake.exec }),
    (error) => error instanceof DaemonError && error.step === 'start',
  )
})

test('forwardPort/removeForward：tcp 映射与 --remove', async () => {
  const fake = makeExec([ok(), ok()])
  await forwardPort({ adb: 'adb', serial: 'S1', port: 43110, exec: fake.exec })
  const removed = await removeForward({ adb: 'adb', serial: 'S1', port: 43110, exec: fake.exec })

  assert.deepEqual(fake.calls[0].args, ['-s', 'S1', 'forward', 'tcp:43110', 'tcp:43110'])
  assert.deepEqual(fake.calls[1].args, ['-s', 'S1', 'forward', '--remove', 'tcp:43110'])
  assert.equal(removed, true)
})

test('stopDaemon：pkill 成功即止，失败退 killall', async () => {
  const precise = makeExec([ok()])
  const first = await stopDaemon({ adb: 'adb', serial: 'S1', exec: precise.exec })
  assert.equal(first.method, 'pkill')
  assert.match(precise.calls[0].args.at(-1), /pkill -f com\.dsh\.mobilebridge\.shelldaemon\.ShellDaemonMain/)

  const fallback = makeExec([fail(1), ok()])
  const second = await stopDaemon({ adb: 'adb', serial: 'S1', exec: fallback.exec })
  assert.equal(second.method, 'killall')
  assert.equal(fallback.calls[1].args.at(-1), 'killall app_process')
})

test('buildDaemonJar：成功返回 jar 路径，失败抛 DaemonError(build)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-android-'))
  const fake = makeExec([ok('BUILD SUCCESSFUL')])
  const built = await buildDaemonJar({ androidDir: dir, exec: fake.exec })
  assert.equal(built.jarPath, jarPathFor(dir))
  assert.ok(fake.calls[0].command.endsWith(process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'))
  assert.deepEqual(fake.calls[0].args, ['--offline', ':app:shellDaemonJar', '--console=plain'])

  const broken = makeExec([fail(1, 'x'.repeat(10) + 'ERROR: boom')])
  await assert.rejects(
    buildDaemonJar({ androidDir: dir, exec: broken.exec }),
    (error) => error instanceof DaemonError && error.step === 'build' && /boom/.test(error.detail),
  )
})

// ---------- 4. 编排 ----------

test('waitForDaemon：前两次失败后成功，返回协商 proto 与尝试次数', async () => {
  let calls = 0
  const rpcFn = async () => {
    calls += 1
    if (calls < 3) throw new Error('connect refused')
    return { proto: 1 }
  }
  const result = await waitForDaemon({ port: 1, attempts: 5, intervalMs: 0, rpcFn, sleep: async () => {} })
  assert.deepEqual(result, { proto: 1, attempts: 3 })
})

test('waitForDaemon：耗尽尝试次数抛 DaemonError(ping)', async () => {
  await assert.rejects(
    waitForDaemon({
      port: 1,
      attempts: 2,
      intervalMs: 0,
      rpcFn: async () => {
        throw new DaemonError('connect', 'refused')
      },
      sleep: async () => {},
    }),
    (error) => error instanceof DaemonError && error.step === 'ping' && /refused/.test(error.detail),
  )
})

test('ensureShellDaemon：push→start→forward→ping，stop 逆序清理', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-ensure-'))
  const jarPath = path.join(dir, 'dsh-shell-daemon.jar')
  writeFileSync(jarPath, Buffer.from('PK fake'))

  const fake = makeExec([ok(), ok(), ok(), ok(), ok()])
  const logs = []
  const handle = await ensureShellDaemon({
    serial: 'S1',
    androidDir: dir,
    jarPath,
    port: DEFAULT_DAEMON_PORT,
    exec: fake.exec,
    rpcFn: async () => ({ proto: 1 }),
    logger: (line) => logs.push(line),
  })

  assert.equal(handle.port, DEFAULT_DAEMON_PORT)
  assert.equal(handle.proto, 1)
  assert.deepEqual(
    fake.calls.map((call) => call.args.at(-1)),
    [REMOTE_JAR_PATH, fake.calls[1].args.at(-1), 'tcp:43110'],
  )
  assert.match(fake.calls[1].args.at(-1), /--port 43110/)
  assert.equal(fake.calls[2].args[2], 'forward')

  await handle.stop()
  assert.equal(fake.calls[3].args[3], '--remove')
  assert.match(fake.calls[4].args.at(-1), /^pkill -f /)
  assert.equal(logs.length, 3)
})
