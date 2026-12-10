// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * lib/shell-daemon.js 行为测试：
 *   1. 分帧（encode/decode）与 Kotlin FrameParser 的字节级契约；
 *   2. rpc() 对真 TCP 服务端的成功 / 错误信封 / 超时 / 不可达四条路径；
 *   3. 生命周期函数对 adb / gradle 的命令序列（fake exec 逐条断言）；
 *   4. ensureShellDaemon 的编排与 stop() 的清理顺序；
 *   5. --token 鉴权：HMAC 握手契约（与 Kotlin 侧钉死）、失败路径与 token 生成/校验。
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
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
  generateDaemonToken,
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

/**
 * 起一个最小守护端。
 * options.token 存在时实现完整 HMAC 握手（协议与 Kotlin 侧契约逐字段一致，用 node:crypto 实现）：
 *   hello → 校验 scheme/nonce 长度，回 hmac-sha256 + server proof；
 *   auth  → 校验 client proof（错则回 -32006 auth_failed），对则回 {ok:true, proto:1}。
 * options.onFrame(message, socket, state) 额外观察/响应每条消息（如记录握手后的 ping）。
 * options.daemonProof 错误的 proof 串（模拟冒名服务端）。
 * 返回 state 供断言（seen 消息序列、authOk 等）。
 */
async function startFakeDaemon(handler, options = {}) {
  const { token, daemonProof, onFrame, authFailure } = options
  const state = { seen: [], authOk: false, clientNonce: null, serverNonce: null }
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = rest
      for (const frame of frames) {
        state.seen.push(frame)
        if (token) {
          if (frame.method === 'hello') {
            state.clientNonce = frame.params?.nonce ?? null
            state.serverNonce = createHmac('sha256', token).update('nonce-seed').digest('hex').slice(0, 32)
            // 非 hex 的 clientNonce 会破坏 HMAC 契约，直接拒绝。
            if (!/^[0-9a-f]{16,64}$/.test(state.clientNonce ?? '')) {
              socket.write(
                encodeFrame({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: 'invalid nonce' } }),
              )
              return
            }
            const proof =
              daemonProof ??
              createHmac('sha256', token).update('s|' + state.serverNonce + '|' + state.clientNonce, 'ascii').digest('hex')
            socket.write(
              encodeFrame({
                jsonrpc: '2.0',
                id: frame.id,
                result: { scheme: 'hmac-sha256', nonce: state.serverNonce, proof },
              }),
            )
            return
          }
          if (frame.method === 'auth') {
            const expected =
              createHmac('sha256', token).update('c|' + state.clientNonce + '|' + state.serverNonce, 'ascii').digest('hex')
            if (authFailure || frame.params?.proof !== expected) {
              state.authOk = false
              socket.write(
                encodeFrame({ jsonrpc: '2.0', id: frame.id, error: { code: -32006, message: 'auth_failed' } }),
              )
              socket.end()
              return
            }
            state.authOk = true
            socket.write(encodeFrame({ jsonrpc: '2.0', id: frame.id, result: { ok: true, proto: 1 } }))
            return
          }
          // 握手完成后的正常请求交给 handler / onFrame。
        }
        if (onFrame) {
          onFrame(frame, socket, state)
          continue
        }
        const reply = handler(frame)
        if (reply) socket.write(encodeFrame(reply))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port, state }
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

test('startDaemon：脚本走 app_process + CLASSPATH + 端口 + --token', async () => {
  const fake = makeExec([ok()])
  const token = 'a'.repeat(64)
  await startDaemon({ adb: 'adb', serial: 'S1', port: 43111, exec: fake.exec, token })

  const script = fake.calls[0].args.at(-1)
  assert.deepEqual(fake.calls[0].args.slice(0, 3), ['-s', 'S1', 'shell'])
  assert.match(script, new RegExp('CLASSPATH=' + REMOTE_JAR_PATH))
  assert.match(script, /app_process \/system\/bin/)
  assert.ok(script.includes(DAEMON_MAIN_CLASS))
  assert.match(script, /--port 43111/)
  assert.ok(script.includes('--token ' + token))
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
  assert.match(handle.token, /^[0-9a-f]{64}$/)
  assert.ok(fake.calls[1].args.at(-1).includes('--token ' + handle.token))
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

// ---------- 5. token 鉴权（HMAC 握手契约） ----------

test('generateDaemonToken：64 位小写 hex 且两次调用不同', () => {
  const first = generateDaemonToken()
  const second = generateDaemonToken()
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.match(second, /^[0-9a-f]{64}$/)
  assert.notEqual(first, second)
})

test('decodeFrames：坏 JSON 抛 DaemonError(frame) 而非裸 SyntaxError（S11）', () => {
  const body = Buffer.from('{"jsonrpc":"2.0","id":1,', 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  assert.throws(
    () => decodeFrames(Buffer.concat([header, body])),
    (error) => error instanceof DaemonError && error.step === 'frame' && /malformed json/.test(error.message),
  )
})

test('rpc+token：假守护完成完整握手后拿到 ping result，client proof 契约正确', async () => {
  const token = 'a'.repeat(64)
  let pingArrived = false
  const daemon = await startFakeDaemon(
    (frame) => ({ jsonrpc: '2.0', id: frame.id, result: { proto: 1, echo: frame.method } }),
    { token },
  )
  try {
    const result = await rpc(daemon.port, 'ping', undefined, { token, timeoutMs: 3000 })
    assert.deepEqual(result, { proto: 1, echo: 'ping' })
    assert.equal(daemon.state.authOk, true)
    assert.match(daemon.state.clientNonce, /^[0-9a-f]{16,64}$/)
    // 契约字段：hello 前置、auth 次之、ping 最后（同一连接内）。
    const methods = daemon.state.seen.map((frame) => frame.method)
    assert.deepEqual(methods, ['hello', 'auth', 'ping'])
  } finally {
    daemon.server.close()
  }
})

test('rpc+token：旧守护不认识 hello（method_not_found）→ DaemonError(auth)', async () => {
  const token = 'a'.repeat(64)
  const daemon = await startFakeDaemon((frame) => ({
    jsonrpc: '2.0',
    id: frame.id,
    error: { code: -32601, message: 'method_not_found' },
  }))
  try {
    await assert.rejects(
      rpc(daemon.port, 'ping', undefined, { token, timeoutMs: 3000 }),
      (error) =>
        error instanceof DaemonError &&
        error.step === 'auth' &&
        /method_not_found/.test(error.message),
    )
  } finally {
    daemon.server.close()
  }
})

test('rpc+token：server proof 错 → DaemonError(auth)，消息含 proof mismatch', async () => {
  const token = 'a'.repeat(64)
  const daemon = await startFakeDaemon(() => null, { token, daemonProof: '0'.repeat(64) })
  try {
    await assert.rejects(
      rpc(daemon.port, 'ping', undefined, { token, timeoutMs: 3000 }),
      (error) =>
        error instanceof DaemonError &&
        error.step === 'auth' &&
        /proof mismatch/.test(error.message),
    )
  } finally {
    daemon.server.close()
  }
})

test('rpc+token：守护在 auth 阶段回 -32006 auth_failed → DaemonError(auth)', async () => {
  const token = 'a'.repeat(64)
  // server proof 用真 token 签（client 侧校验通过），auth 阶段故意回 auth_failed，
  // 模拟 client proof 错误时服务端的行为（连接随后被服务端关闭）。
  const daemon = await startFakeDaemon(() => null, { token, authFailure: true })
  try {
    await assert.rejects(
      rpc(daemon.port, 'ping', undefined, { token, timeoutMs: 3000 }),
      (error) =>
        error instanceof DaemonError &&
        error.step === 'auth' &&
        /auth_failed/.test(error.message),
    )
  } finally {
    daemon.server.close()
  }
})

test('startDaemon：缺 token 且未 allowAnonymous → 抛 DaemonError(start)', async () => {
  const fake = makeExec([])
  await assert.rejects(
    startDaemon({ adb: 'adb', serial: 'S1', exec: fake.exec }),
    (error) =>
      error instanceof DaemonError &&
      error.step === 'start' &&
      /daemon token is required/.test(error.message),
  )
  assert.equal(fake.calls.length, 0, '校验必须发生在 exec 之前')
})

test('startDaemon：allowAnonymous=true → 脚本含 --allow-anonymous 且不含 --token', async () => {
  const fake = makeExec([ok()])
  await startDaemon({ adb: 'adb', serial: 'S1', exec: fake.exec, allowAnonymous: true })
  const script = fake.calls[0].args.at(-1)
  assert.ok(script.includes('--allow-anonymous'))
  assert.ok(!script.includes('--token'))
})

test('startDaemon：非 hex / 超短 token 被 assertDaemonToken 拒绝（防注入）', async () => {
  const bad = ['zz'.repeat(32), 'a'.repeat(31), 'a'.repeat(129), 'abc']
  for (const token of bad) {
    const fake = makeExec([])
    await assert.rejects(
      startDaemon({ adb: 'adb', serial: 'S1', exec: fake.exec, token }),
      (error) =>
        error instanceof DaemonError &&
        error.step === 'start' &&
        /invalid daemon token/.test(error.message),
    )
    assert.equal(fake.calls.length, 0, '校验必须发生在 exec 之前')
  }
})

test('waitForDaemon：token 透传给 rpcFn（第三个参数 options.token）', async () => {
  const token = 'b'.repeat(64)
  const captured = []
  const rpcFn = async (port, method, params, options) => {
    captured.push(options)
    return { proto: 1 }
  }
  const result = await waitForDaemon({ port: 1, attempts: 1, intervalMs: 0, rpcFn, token })
  assert.deepEqual(result, { proto: 1, attempts: 1 })
  assert.deepEqual(captured, [{ token }])
})

test('ensureShellDaemon：allowAnonymous=true → handle.token 为 undefined 且脚本含 --allow-anonymous', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-ensure-anon-'))
  const jarPath = path.join(dir, 'dsh-shell-daemon.jar')
  writeFileSync(jarPath, Buffer.from('PK fake'))
  const fake = makeExec([ok(), ok(), ok(), ok(), ok()])
  const handle = await ensureShellDaemon({
    serial: 'S1',
    androidDir: dir,
    jarPath,
    port: DEFAULT_DAEMON_PORT,
    exec: fake.exec,
    rpcFn: async () => ({ proto: 1 }),
    allowAnonymous: true,
  })
  assert.equal(handle.token, undefined)
  assert.ok(fake.calls[1].args.at(-1).includes('--allow-anonymous'))
  assert.ok(!fake.calls[1].args.at(-1).includes('--token'))
  await handle.stop()
})
