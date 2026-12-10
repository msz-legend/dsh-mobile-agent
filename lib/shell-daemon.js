// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * shell-daemon 的 PC 侧生命周期：build jar → adb push → app_process 拉起 → adb forward → ping 校验 → 停止。
 *
 * 设计约束：
 *  - 不直接调 child_process，执行器由调用方注入（单测用 fake exec 逐条断言命令）；
 *  - 协议是 4 字节大端长度前缀 + JSON-RPC 2.0，与 android/.../shelldaemon 下 Kotlin 实现严格对齐；
 *  - 可选 --token 鉴权：连接先做 HMAC-SHA256 握手（hello/auth），契约与 Kotlin 侧钉死；
 *  - 任何一步失败都抛带 step 字段的错误，方便上层（路由 / CLI）给出可执行提示。
 */

import { spawn } from 'node:child_process'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { statSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** 守护主类（app_process 的第二个参数）。 */
export const DAEMON_MAIN_CLASS = 'com.dsh.mobilebridge.shelldaemon.ShellDaemonMain'

/** 设备侧默认监听端口（与 ShellDaemonMain.DEFAULT_PORT 一致）。 */
export const DEFAULT_DAEMON_PORT = 43110

/** 设备侧 jar 落地路径（/data/local/tmp 对 shell uid 可写可执行）。 */
export const REMOTE_JAR_PATH = '/data/local/tmp/dsh-shell-daemon.jar'

/** 帧上限，与 FrameParser.DEFAULT_MAX_FRAME_BYTES 一致（8MB）。 */
export const MAX_FRAME_BYTES = 8 * 1024 * 1024

/** 协议版本，与 RpcHandler 的 proto 一致。 */
export const PROTOCOL_VERSION = 1

export class DaemonError extends Error {
  constructor(step, message, detail) {
    super(message)
    this.name = 'DaemonError'
    this.step = step
    if (detail !== undefined) this.detail = detail
  }
}

/**
 * 生成守护 token：64 位小写 hex（32 字节随机）。
 * 调用方必须保存返回值——后续 rpc() / ensureShellDaemon() 的 HMAC 握手都要用它。
 */
export function generateDaemonToken() {
  return randomBytes(32).toString('hex')
}

/**
 * 校验 daemon token 是 32-128 位小写 hex（与 Kotlin 侧 --token 的约定一致）。
 * token 会被拼进设备端 shell 启动脚本，必须先证明是纯 hex 才允许拼接（防注入）。
 * 不合法时抛 DaemonError('start', 'invalid daemon token: ...')；合法时原样返回。
 */
export function assertDaemonToken(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{32,128}$/.test(token)) {
    const got =
      typeof token === 'string' ? 'got string of length ' + token.length : 'got ' + typeof token
    throw new DaemonError(
      'start',
      'invalid daemon token: expected 32-128 lowercase hex characters, ' + got,
    )
  }
  return token
}

/** Gradle 产物路径（android/app/build/outputs/shell-daemon/dsh-shell-daemon.jar）。 */
export const jarPathFor = (androidDir) =>
  path.join(androidDir, 'app', 'build', 'outputs', 'shell-daemon', 'dsh-shell-daemon.jar')

/** 把一条 JSON-RPC 请求编码成 4 字节大端长度前缀帧。 */
export function encodeFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.alloc(4)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

/**
 * 增量解析：喂入任意切片，吐出完整帧；不足一帧的尾巴留在 rest 里。
 * 超长帧直接抛错（防内存撑爆），与 FrameParser 的行为一致。
 */
export function decodeFrames(buffer) {
  const frames = []
  let rest = buffer
  while (rest.length >= 4) {
    const length = rest.readUInt32BE(0)
    if (length > MAX_FRAME_BYTES) {
      throw new DaemonError('frame', 'frame too large: ' + length)
    }
    if (rest.length < 4 + length) break
    const body = rest.subarray(4, 4 + length)
    let payload
    try {
      payload = JSON.parse(body.toString('utf8'))
    } catch (error) {
      // S11：裸 SyntaxError 丢掉上下文，上层拿不到 step；统一包装成带 step 的 DaemonError。
      throw new DaemonError('frame', 'malformed json in frame: ' + error.message)
    }
    frames.push(payload)
    rest = rest.subarray(4 + length)
  }
  return { frames, rest }
}

/** 默认执行器：不走 shell，参数按数组传，避免拼接注入。 */
export const defaultExec = (command, args, options = {}) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { windowsHide: true, ...options })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: stderr + error.message }))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })

/** 常数时间比较两条 hex 串（防逐字节计时侧信道；长度不同直接不等）。 */
function hexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length !== b.length) return false
  try {
    return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'))
  } catch {
    return false
  }
}

/**
 * token 鉴权握手（契约与 Kotlin 侧钉死，同一连接内，帧格式与正常 RPC 相同）：
 *   1. client → hello {nonce: clientNonce(16-64 hex)}
 *   2. server → {scheme:'hmac-sha256', nonce: serverNonce(32 hex), proof: HMAC(key=token, "s|server|client")}
 *   3. client 校验 server proof（防本机冒名监听）→ auth {proof: HMAC(key=token, "c|client|server")}
 *   4. server → {ok:true, proto:1}
 * 握手完成前发其他 method → -32005 auth_required；proof 错 → -32006 auth_failed。
 * 任何一步失败（非 JSON / 缺字段 / proof 不匹配 / error 信封）都抛 DaemonError('auth', 原因, detail)。
 */
async function handshake(socket, token, timeoutMs) {
  const clientNonce = randomBytes(16).toString('hex')
  const hmac = (msg) => createHmac('sha256', token).update(msg, 'ascii').digest('hex')

  // 握手期间独占收帧：常驻缓冲逐帧消费，rpc 主流程在握手完成前不看 data。
  // 这样服务端任何时刻到达的帧都不会被漏读，也不会被错认成 RPC 应答。
  let hbuffer = Buffer.alloc(0)
  const readers = new Set()

  /** 尝试从 hbuffer 切一帧给 reader；不够一帧返回 false，坏帧直接 reject。 */
  const consume = (reader) => {
    if (hbuffer.length < 4) return false
    const length = hbuffer.readUInt32BE(0)
    if (hbuffer.length < 4 + length) return false
    const body = hbuffer.subarray(4, 4 + length)
    hbuffer = hbuffer.subarray(4 + length)
    let frame
    try {
      frame = JSON.parse(body.toString('utf8'))
    } catch (error) {
      reader.reject(new Error('malformed json in handshake frame: ' + error.message))
      return true
    }
    reader.resolve(frame)
    return true
  }

  const onData = (chunk) => {
    hbuffer = Buffer.concat([hbuffer, chunk])
    for (const reader of [...readers]) {
      if (consume(reader)) readers.delete(reader)
    }
  }
  const onError = (error) => {
    for (const reader of readers) reader.reject(error)
    readers.clear()
  }
  socket.on('data', onData)
  socket.on('error', onError)

  /** 等下一帧响应；超时按握手失败处理（rpc 层会包装成 DaemonError('auth')）。 */
  const readFrame = () =>
    new Promise((resolve, reject) => {
      let settledReader = false
      const reader = {
        resolve: (frame) => {
          if (settledReader) return
          settledReader = true
          clearTimeout(timer)
          resolve(frame)
        },
        reject: (error) => {
          if (settledReader) return
          settledReader = true
          clearTimeout(timer)
          reject(error)
        },
      }
      const timer = setTimeout(
        () => reader.reject(new Error('handshake frame timeout after ' + timeoutMs + 'ms')),
        timeoutMs,
      )
      readers.add(reader)
      if (consume(reader)) readers.delete(reader)
    })

  const expectResult = (frame, stage) => {
    if (!frame || typeof frame !== 'object') {
      throw new DaemonError('auth', stage + ': invalid response envelope')
    }
    if (frame.error) {
      throw new DaemonError('auth', stage + ' rejected: ' + (frame.error.message || 'unknown error'), frame.error)
    }
    if (!frame.result || typeof frame.result !== 'object') {
      throw new DaemonError('auth', stage + ': missing result object')
    }
    return frame.result
  }

  const write = (payload) =>
    new Promise((resolve, reject) => {
      socket.write(encodeFrame(payload), (error) => (error ? reject(error) : resolve()))
    })

  // 1. hello
  await write({ jsonrpc: '2.0', id: 0, method: 'hello', params: { nonce: clientNonce } })
  let result
  try {
    result = expectResult(await readFrame(), 'hello')
  } catch (error) {
    if (error instanceof DaemonError) throw error
    throw new DaemonError('auth', 'hello failed: ' + error.message)
  }
  if (result.scheme !== 'hmac-sha256') {
    throw new DaemonError('auth', 'hello: unexpected scheme ' + JSON.stringify(result.scheme ?? null))
  }
  const serverNonce = result.nonce
  const serverProof = result.proof
  if (typeof serverNonce !== 'string' || !/^[0-9a-f]{32}$/.test(serverNonce)) {
    throw new DaemonError('auth', 'hello: invalid server nonce')
  }
  if (typeof serverProof !== 'string' || serverProof.length !== 64) {
    throw new DaemonError('auth', 'hello: missing or malformed server proof')
  }
  if (!hexEqual(serverProof, hmac('s|' + serverNonce + '|' + clientNonce))) {
    throw new DaemonError('auth', 'hello: server proof mismatch (wrong token or spoofed listener)')
  }

  // 3. auth（client 侧 proof：c|client|server，防回放也防冒名）
  await write({ jsonrpc: '2.0', id: 1, method: 'auth', params: { proof: hmac('c|' + clientNonce + '|' + serverNonce) } })
  try {
    result = expectResult(await readFrame(), 'auth')
  } catch (error) {
    if (error instanceof DaemonError) throw error
    throw new DaemonError('auth', 'auth failed: ' + error.message)
  }
  if (result.ok !== true) {
    throw new DaemonError('auth', 'auth: server did not confirm (ok!==true)')
  }
  socket.off('data', onData)
  socket.off('error', onError)
}

/**
 * 单次 JSON-RPC 调用（每次新建短连接；守护端支持多帧，但这里用一次一帧 simplest）。
 * 真机验证过：同一连接连续两帧在旧版守护上有重复应答 bug，客户端侧一请求一连接最稳。
 * options.token 存在时先完成 HMAC 握手再发真实请求；缺省时行为与旧版完全一致。
 */
export function rpc(port, method, params, options = {}) {
  const { host = '127.0.0.1', timeoutMs = 10000, id = 1, socketFactory, token } = options
  const request = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }
  return new Promise((resolve, reject) => {
    let socket
    try {
      socket = socketFactory ? socketFactory() : net.connect({ host, port })
    } catch (error) {
      reject(new DaemonError('connect', 'daemon unreachable: ' + error.message))
      return
    }
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(
      () => finish(new DaemonError('timeout', 'daemon did not answer within ' + timeoutMs + 'ms')),
      timeoutMs,
    )
    socket.on('error', (error) =>
      finish(new DaemonError('connect', 'daemon unreachable: ' + error.message)),
    )
    let handshaked = false
    socket.on('connect', () => {
      if (!token) {
        socket.write(encodeFrame(request))
        return
      }
      // 先握手再发真实请求；握手失败一律 DaemonError('auth')，可读原因进 message。
      handshake(socket, token, timeoutMs)
        .then(() => {
          // 握手帧不进 RPC 缓冲：清空后才开始收正常应答。
          handshaked = true
          buffer = Buffer.alloc(0)
          socket.write(encodeFrame(request))
        })
        .catch((error) => {
          if (error instanceof DaemonError) finish(error)
          else finish(new DaemonError('auth', 'handshake failed: ' + error.message))
        })
    })
    socket.on('data', (chunk) => {
      if (token && !handshaked) return // 握手帧由 handshake() 独占消费
      buffer = Buffer.concat([buffer, chunk])
      let parsed
      try {
        parsed = decodeFrames(buffer)
      } catch (error) {
        finish(error)
        return
      }
      buffer = parsed.rest
      if (parsed.frames.length === 0) return
      const frame = parsed.frames[0]
      if (frame.error) {
        finish(new DaemonError('rpc', frame.error.message, frame.error))
        return
      }
      finish(null, frame.result)
    })
  })
}

/** 构建 dex jar（调用 gradlew :app:shellDaemonJar）。 */
export async function buildDaemonJar({ androidDir, exec = defaultExec, timeoutMs } = {}) {
  if (!androidDir) throw new DaemonError('build', 'androidDir is required')
  const wrapper = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'
  const command = path.join(androidDir, wrapper)
  const result = await exec(command, ['--offline', ':app:shellDaemonJar', '--console=plain'], {
    cwd: androidDir,
    timeoutMs,
  })
  if (result.code !== 0) {
    throw new DaemonError('build', 'gradle build failed (exit ' + result.code + ')', tail(result.stderr || result.stdout))
  }
  const jarPath = jarPathFor(androidDir)
  return { jarPath, log: tail(result.stdout) }
}

/** 校验 jar 存在，缺失时给出可执行的一行命令。 */
export function assertJar(jarPath) {
  try {
    const stat = statSync(jarPath)
    if (!stat.isFile() || stat.size === 0) throw new Error('empty')
    return stat.size
  } catch {
    throw new DaemonError(
      'jar',
      'shell daemon jar not found: ' +
        jarPath +
        ' (run: cd android && ./gradlew :app:shellDaemonJar)',
    )
  }
}

/** adb push：把 jar 放到 /data/local/tmp。 */
export async function pushDaemonJar({
  adb = 'adb',
  serial,
  jarPath,
  remote = REMOTE_JAR_PATH,
  exec = defaultExec,
} = {}) {
  const bytes = assertJar(jarPath)
  const args = [...(serial ? ['-s', serial] : []), 'push', jarPath, remote]
  const result = await exec(adb, args)
  if (result.code !== 0) {
    throw new DaemonError('push', 'adb push failed (exit ' + result.code + ')', tail(result.stderr))
  }
  return { remote, bytes }
}

/**
 * app_process 拉起守护；adb shell 常以非 0 退出但进程已起，故只记录不改判。
 * token（32-128 位小写 hex）拼进 --token 启动鉴权模式；allowAnonymous=true 则加 --allow-anonymous。
 * 两者都不给时抛 DaemonError('start')——先校验 token 是纯 hex 再拼接（防脚本注入）。
 */
export async function startDaemon({
  adb = 'adb',
  serial,
  port = DEFAULT_DAEMON_PORT,
  remote = REMOTE_JAR_PATH,
  exec = defaultExec,
  token,
  allowAnonymous = false,
} = {}) {
  let authArgs = ''
  if (allowAnonymous) {
    authArgs = ' --allow-anonymous'
  } else {
    if (token === undefined) {
      throw new DaemonError('start', 'daemon token is required (pass token or allowAnonymous)')
    }
    assertDaemonToken(token)
    authArgs = ' --token ' + token
  }
  const inner =
    'CLASSPATH=' +
    remote +
    ' app_process /system/bin ' +
    DAEMON_MAIN_CLASS +
    ' --port ' +
    port +
    authArgs
  const script = "nohup sh -c '" + inner + "' >/dev/null 2>&1 &"
  const result = await exec(adb, [...(serial ? ['-s', serial] : []), 'shell', script])
  const blocked = /SecurityException|Permission denied/.test(result.stderr || '')
  if (blocked) {
    throw new DaemonError('start', 'shell refused to start the daemon', tail(result.stderr))
  }
  return { port, remote, exitedNonZero: result.code !== 0 }
}

/** adb forward tcp:p tcp:p（守护只监听 127.0.0.1，必须转发）。 */
export async function forwardPort({ adb = 'adb', serial, port = DEFAULT_DAEMON_PORT, exec = defaultExec } = {}) {
  const result = await exec(adb, [
    ...(serial ? ['-s', serial] : []),
    'forward',
    'tcp:' + port,
    'tcp:' + port,
  ])
  if (result.code !== 0) {
    throw new DaemonError('forward', 'adb forward failed (exit ' + result.code + ')', tail(result.stderr))
  }
  return { port }
}

/** 解除转发（幂等；失败只返回 false，不抛）。 */
export async function removeForward({ adb = 'adb', serial, port = DEFAULT_DAEMON_PORT, exec = defaultExec } = {}) {
  const result = await exec(adb, [
    ...(serial ? ['-s', serial] : []),
    'forward',
    '--remove',
    'tcp:' + port,
  ])
  return result.code === 0
}

/** 停止守护：优先精确匹配主类，退回 killall app_process。 */
export async function stopDaemon({ adb = 'adb', serial, exec = defaultExec } = {}) {
  const prefix = serial ? ['-s', serial] : []
  const precise = await exec(adb, [...prefix, 'shell', 'pkill -f ' + DAEMON_MAIN_CLASS])
  if (precise.code === 0) return { stopped: true, method: 'pkill' }
  const fallback = await exec(adb, [...prefix, 'shell', 'killall app_process'])
  return { stopped: fallback.code === 0, method: 'killall' }
}

/** 轮询 ping 直到守护就绪；返回协商后的 proto。token 透传给 rpc 做 HMAC 握手。 */
export async function waitForDaemon({
  port = DEFAULT_DAEMON_PORT,
  attempts = 20,
  intervalMs = 250,
  rpcFn = rpc,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  token,
} = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      const result = await rpcFn(port, 'ping', undefined, { token })
      return { proto: result?.proto ?? null, attempts: i + 1 }
    } catch (error) {
      lastError = error
      await sleep(intervalMs)
    }
  }
  throw new DaemonError('ping', 'daemon did not become ready', lastError?.message)
}

/**
 * 一站式准备：可选构建 → push → 起进程 → forward → ping。
 * 鉴权：allowAnonymous=true 时不带 token 启动（resolvedToken 为 undefined）；
 * 否则用传入 token 或自动 generateDaemonToken()（调用方必须保存 handle.token 供后续 rpc 用）。
 * 返回的 handle.stop() 会撤转发并杀进程。
 */
export async function ensureShellDaemon({
  serial,
  adb = 'adb',
  androidDir,
  port = DEFAULT_DAEMON_PORT,
  jarPath,
  exec = defaultExec,
  build = false,
  rpcFn = rpc,
  logger = () => {},
  token,
  allowAnonymous = false,
} = {}) {
  const resolvedToken = allowAnonymous ? undefined : (token ?? generateDaemonToken())
  let resolvedJar = jarPath
  if (build) {
    const built = await buildDaemonJar({ androidDir, exec })
    resolvedJar = built.jarPath
  }
  if (!resolvedJar) {
    if (!androidDir) throw new DaemonError('jar', 'androidDir or jarPath is required')
    resolvedJar = jarPathFor(androidDir)
  }
  logger('push ' + resolvedJar)
  await pushDaemonJar({ adb, serial, jarPath: resolvedJar, exec })
  logger('start daemon on port ' + port)
  await startDaemon({ adb, serial, port, exec, token: resolvedToken, allowAnonymous })
  await forwardPort({ adb, serial, port, exec })
  const ready = await waitForDaemon({ port, rpcFn, token: resolvedToken })
  logger('daemon ready (proto ' + ready.proto + ', ' + ready.attempts + ' ping)')
  return {
    port,
    proto: ready.proto,
    jarPath: resolvedJar,
    token: resolvedToken,
    async stop() {
      await removeForward({ adb, serial, port, exec })
      await stopDaemon({ adb, serial, exec })
    },
  }
}

const tail = (text, limit = 400) =>
  String(text || '')
    .trim()
    .split('\n')
    .slice(-4)
    .join(' | ')
    .slice(0, limit)
