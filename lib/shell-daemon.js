// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * shell-daemon 的 PC 侧生命周期：build jar → adb push → app_process 拉起 → adb forward → ping 校验 → 停止。
 *
 * 设计约束：
 *  - 不直接调 child_process，执行器由调用方注入（单测用 fake exec 逐条断言命令）；
 *  - 协议是 4 字节大端长度前缀 + JSON-RPC 2.0，与 android/.../shelldaemon 下 Kotlin 实现严格对齐；
 *  - 任何一步失败都抛带 step 字段的错误，方便上层（路由 / CLI）给出可执行提示。
 */

import { spawn } from 'node:child_process'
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
    frames.push(JSON.parse(body.toString('utf8')))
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

/**
 * 单次 JSON-RPC 调用（每次新建短连接；守护端支持多帧，但这里用一次一帧 simplest）。
 * 真机验证过：同一连接连续两帧在旧版守护上有重复应答 bug，客户端侧一请求一连接最稳。
 */
export function rpc(port, method, params, options = {}) {
  const { host = '127.0.0.1', timeoutMs = 10000, id = 1, socketFactory } = options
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
    socket.on('connect', () => socket.write(encodeFrame(request)))
    socket.on('data', (chunk) => {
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
    socket.on('error', (error) =>
      finish(new DaemonError('connect', 'daemon unreachable: ' + error.message)),
    )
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

/** app_process 拉起守护；adb shell 常以非 0 退出但进程已起，故只记录不改判。 */
export async function startDaemon({
  adb = 'adb',
  serial,
  port = DEFAULT_DAEMON_PORT,
  remote = REMOTE_JAR_PATH,
  exec = defaultExec,
} = {}) {
  const inner =
    'CLASSPATH=' +
    remote +
    ' app_process /system/bin ' +
    DAEMON_MAIN_CLASS +
    ' --port ' +
    port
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

/** 轮询 ping 直到守护就绪；返回协商后的 proto。 */
export async function waitForDaemon({
  port = DEFAULT_DAEMON_PORT,
  attempts = 20,
  intervalMs = 250,
  rpcFn = rpc,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  let lastError
  for (let i = 0; i < attempts; i += 1) {
    try {
      const result = await rpcFn(port, 'ping')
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
} = {}) {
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
  await startDaemon({ adb, serial, port, exec })
  await forwardPort({ adb, serial, port, exec })
  const ready = await waitForDaemon({ port, rpcFn })
  logger('daemon ready (proto ' + ready.proto + ', ' + ready.attempts + ' ping)')
  return {
    port,
    proto: ready.proto,
    jarPath: resolvedJar,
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
