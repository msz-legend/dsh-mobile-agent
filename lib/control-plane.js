// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 控制平面（Control Plane）：PC 端 DSH Agent → 手机 App 设备控制的专用 WebSocket 通道。
 *
 * 设计原则（来自 docs/design/TECH-DESIGN.md §2 / §8.1）：
 *   - 传输：专用 WebSocket，在 edge 自有路径 /plugins/dsh-mobile-bridge/control 本地终结；
 *   - 复用 edgePort；鉴权沿用现有 authenticate()；
 *   - v1 单设备；高危 action 黑名单全部拒绝；
 *   - 帧结构：JSON 文本帧（指令/结果/事件） + 0x01 二进制帧（截图）。
 *
 * 帧结构（§2.2）：
 *   - PC → 手机：JSON { type:"instruction", instructionId, sessionId, deviceId?, action, payload, timeoutMs, issuedAt }
 *   - 手机 → PC：JSON { type:"result", instructionId, status, data?, error?, finishedAt }
 *   - 手机 → PC：JSON { type:"event", event, payload }（不绑定 instruction）
 *   - 截图：二进制帧，1字节 0x01 + 4字节大端instructionId长度 + instructionId + 图片字节
 *
 * 幂等：手机侧按 instructionId 去重，PC 侧同一 instructionId 只注册一个 pending promise。
 * 超时：按 timeoutMs 计时，超时返回 { status:'timeout' }，不自动重试有副作用的 action。
 * 离线：设备离线时所有 pending fail-closed { status:'error', error:{ code:'device_offline' } }。
 * 重连：新连接顶替旧连接（同一 deviceId）；重连后 PC 端 replayPending 重发未决指令。
 */
import { WebSocketServer } from 'ws'
import { parseCookies } from './http-utils.js'
import { createShadowClient, createShadowStateTracker } from './shadow-client.js'
import { friendlyError } from './errcode.js'

/** C-13：device_offline 统一双语文案（errcode.js 集中登记，手机/PC 展示同源）。 */
const offlineError = (message) => ({ code: 'device_offline', message, friendly: friendlyError('device_offline') })

// ---- 帧类型常量 ----
const FRAME_TYPE_SCREENSHOT = 0x01

/** 构造截图二进制帧：1字节类型 + 4字节大端id长度 + id + 图片字节 */
export function encodeScreenshotFrame(instructionId, imageData) {
  const idBytes = Buffer.from(instructionId, 'utf8')
  const idLenBuf = Buffer.alloc(4)
  idLenBuf.writeUInt32BE(idBytes.length, 0)
  return Buffer.concat([Buffer.from([FRAME_TYPE_SCREENSHOT]), idLenBuf, idBytes, Buffer.from(imageData)])
}

/** 解码截图二进制帧，无效返回 null */
export function decodeScreenshotFrame(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 5) return null
  if (frame[0] !== FRAME_TYPE_SCREENSHOT) return null
  const idLen = frame.readUInt32BE(1)
  if (frame.length < 5 + idLen) return null
  return {
    instructionId: frame.subarray(5, 5 + idLen).toString('utf8'),
    imageData: frame.subarray(5 + idLen),
  }
}

/** 解析 JSON 文本帧 */
export function parseTextFrame(data) {
  try {
    const parsed = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** 构造 JSON 文本帧 */
export function encodeTextFrame(payload) {
  return JSON.stringify(payload)
}

/**
 * 创建控制平面。
 * @param {object} deps - { config, log, pairing, hub, authenticate?, onProfile?, personalAgent?, shadowTracker? }
 *   shadowTracker：虚拟屏设备态跟踪器（lib/shadow-client.js），缺省自建。
 *   设备事件流是它唯一的输入；接不到也不影响主流程（ingest 失败只 log）。
 */
export function createControlPlane({
  config,
  log,
  pairing,
  hub,
  authenticate,
  onProfile,
  personalAgent,
  shadowTracker,
}) {
  // 鉴权：优先用传入的，否则从 cookie 解析设备令牌
  const auth =
    authenticate ??
    ((req) => {
      const cookies = parseCookies(req.headers.cookie)
      return cookies.dmb === undefined ? undefined : pairing.authenticate(cookies.dmb)
    })

  // deviceId → WebSocket（一设备一连接，新连接顶替旧连接）
  const connections = new Map()
  // 手机个人智能体页的数据面桥接（index.js 在控制面创建后注入，避免循环依赖）
  let mobilePersonalAgent
  // instructionId → { resolve, timer, deviceId, createdAt, instruction, promise }
  const pending = new Map()
  // deviceId → { lastPing }
  const heartbeats = new Map()
  // 至少容忍三个心跳周期；无效或极端值回退默认，避免定时器溢出/忙循环。
  const HEARTBEAT_INTERVAL_MS = Number.isFinite(config?.heartbeatIntervalMs) && config.heartbeatIntervalMs >= 100 && config.heartbeatIntervalMs <= 600_000
    ? Math.floor(config.heartbeatIntervalMs) : 5_000
  const PING_TIMEOUT_MS = Number.isFinite(config?.heartbeatTimeoutMs) && config.heartbeatTimeoutMs >= HEARTBEAT_INTERVAL_MS * 3 && config.heartbeatTimeoutMs <= 1_800_000
    ? Math.floor(config.heartbeatTimeoutMs) : Math.max(15_000, HEARTBEAT_INTERVAL_MS * 3)
  // result(screenshotFollows) 之后等待 0x01 二进制帧的兜底时间，可配置便于测试
  const SCREENSHOT_FALLBACK_MS =
    Number.isFinite(config?.screenshotFallbackMs) && config.screenshotFallbackMs > 0 ? config.screenshotFallbackMs : 5000
  // 重连回放保护：按 pending 插入顺序最多回放 N 条；超期项按现有超时语义直接清理。
  const REPLAY_LIMIT = Number.isFinite(config?.replayLimit) && config.replayLimit >= 1 ? Math.floor(config.replayLimit) : 32
  const REPLAY_GRACE_MS = Number.isFinite(config?.replayGraceMs) && config.replayGraceMs >= 0 ? config.replayGraceMs : 5000
  // notify 帧序号：单调递增，手机端按 seq 去重（重连/重放不会重复弹同一会话完成）。
  // seq 种子用启动毫秒时间戳：插件热重载/宿主重启后模块级计数器会归零，
  // 而手机端 seenNotifySeq 按 seq 去重会把新进程的低 seq 通知全部静默吞掉
  // （2026-12-23 真机验收复现：重载后 approval 卡片不再弹出）。时间戳种子
  // 保证新进程 seq 严格大于旧进程，Date.now() << 2^53 无精度问题。
  let notifySeq = Math.max(1, Date.now())
  let _wss = null

  // 虚拟屏设备态跟踪器：screen_state / foreground_app 事件在这里被折成
  // { secure, locked, foregroundSensitive } 三个 flag，供 lib/shadow-client.js 注入 params。
  const shadow = shadowTracker ?? createShadowStateTracker()

  const resolveDeviceId = (deviceId) => {
    if (typeof deviceId === 'string' && deviceId !== '') {
      const ws = connections.get(deviceId)
      if (ws !== undefined && ws.readyState === 1) return deviceId
    }
    // v1 fallback：取唯一在线设备
    for (const [id, ws] of connections) {
      if (ws.readyState === 1) return id
    }
    return undefined
  }

  // 回放候选筛选：保留 Map 插入顺序，不按 action/风险重排；超期项按现有 timeout 语义清理。
  const isReplayExpired = (entry) => {
    const instruction = entry.instruction ?? {}
    const issuedAt = Number.isFinite(instruction.issuedAt)
      ? instruction.issuedAt
      : Number.isFinite(instruction.createdAt)
        ? instruction.createdAt
        : Number.isFinite(entry.createdAt)
          ? entry.createdAt
          : Date.now()
    const timeoutMs = Number.isFinite(instruction.timeoutMs) && instruction.timeoutMs > 0 ? instruction.timeoutMs : 15_000
    return Date.now() - issuedAt > timeoutMs + REPLAY_GRACE_MS
  }

  const settleExpiredReplay = (id, entry) => {
    if (pending.get(id) !== entry) return false
    clearTimeout(entry.timer)
    if (entry.screenshotFallbackTimer !== undefined) {
      clearTimeout(entry.screenshotFallbackTimer)
      entry.screenshotFallbackTimer = undefined
    }
    pending.delete(id)
    if (typeof entry.resolve === 'function') {
      entry.resolve({ instructionId: id, status: 'timeout', finishedAt: Date.now() })
    }
    return true
  }

  const buildReplayFrame = (deviceId, item) => ({
    type: 'instruction',
    instructionId: item.instructionId,
    sessionId: item.instruction.sessionId ?? '',
    deviceId,
    action: item.instruction.action,
    payload: item.instruction.payload ?? {},
    timeoutMs: item.instruction.timeoutMs ?? 15_000,
    issuedAt: item.instruction.issuedAt ?? item.instruction.createdAt ?? Date.now(),
    _replay: true,
  })

  const collectReplayCandidates = (deviceId) => {
    const items = []
    let expired = 0
    let skipped = 0
    let capped = 0
    for (const [id, entry] of pending) {
      if (entry.deviceId !== deviceId) continue
      if (entry.instruction === undefined) {
        skipped += 1
        continue
      }
      if (isReplayExpired(entry)) {
        if (settleExpiredReplay(id, entry)) expired += 1
        continue
      }
      if (items.length >= REPLAY_LIMIT) {
        capped += 1
        continue
      }
      items.push({ instructionId: id, instruction: entry.instruction })
    }
    return { items, expired, skipped, capped }
  }

  // 结果状态白名单（§6）：设备回传的任意字符串不得原样透传
  const RESULT_STATUSES = new Set(['ok', 'error', 'cancelled', 'timeout'])
  const normalizeStatus = (value) => {
    const status = String(value ?? 'ok')
    if (!RESULT_STATUSES.has(status)) {
      log(`control-plane: unexpected result status ${JSON.stringify(status)}, normalized to error`)
      return 'error'
    }
    return status
  }

  /** 处理设备回传的 WebSocket 消息 */
  const handleMessage = (deviceId, data) => {
    // 二进制截图帧
    if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
      if (buf.length > 0 && buf[0] === FRAME_TYPE_SCREENSHOT) {
        const decoded = decodeScreenshotFrame(buf)
        if (decoded !== null) {
          const entry = pending.get(decoded.instructionId)
          if (entry !== undefined) {
            clearTimeout(entry.timer)
            if (entry.screenshotFallbackTimer !== undefined) {
              clearTimeout(entry.screenshotFallbackTimer)
              entry.screenshotFallbackTimer = undefined
            }
            pending.delete(decoded.instructionId)
            const snapshot = entry.resultSnapshot
            const baseData = snapshot !== undefined && snapshot.data !== null && typeof snapshot.data === 'object' ? snapshot.data : {}
            const { screenshotFollows: _ignored, ...restData } = baseData
            entry.resolve({
              instructionId: decoded.instructionId,
              status: snapshot?.status ?? 'ok',
              error: snapshot?.error,
              data: { ...restData, screenshot: decoded.imageData, format: baseData.format ?? 'png' },
              finishedAt: snapshot?.finishedAt ?? Date.now(),
            })
          }
        }
        return
      }
    }
    const msg = parseTextFrame(data)
    if (msg === null) return
    const type = String(msg.type ?? '')
    if (type === 'pong') {
      const hb = heartbeats.get(deviceId)
      if (hb !== undefined) hb.lastPing = Date.now()
      return
    }
    // 手机端也有自己的应用层心跳：它每 20s 发一次 ping，连续 2 次收不到 pong 就
    // 主动断线重连（WebSocketManager.startAppHeartbeat）。这里必须回 pong，
    // 否则连接每 ~40s 被手机自己掐断一次，指令经常落在重连空窗里。
    if (type === 'ping') {
      const ws = connections.get(deviceId)
      if (ws !== undefined && ws.readyState === 1) {
        try {
          ws.send(encodeTextFrame({ type: 'pong' }))
        } catch {
          /* ignore */
        }
      }
      return
    }
    // 手机上报能力画像：写入 PC 只读缓存，绝不当成某条指令的结果。
    if (type === 'profile') {
      try {
        onProfile?.(msg.profile ?? msg, deviceId)
      } catch (error) {
        log?.(`profile report from ${deviceId} rejected: ${error?.message ?? error}`)
      }
      return
    }
    if (type === 'result') {
      const id = String(msg.instructionId ?? '')
      const entry = pending.get(id)
      if (entry === undefined) return
      const status = normalizeStatus(msg.status)
      const rawData = msg.data
      const follows = rawData !== null && typeof rawData === 'object' && rawData.screenshotFollows === true
      if (follows) {
        // 截图：手机先发 result(data.screenshotFollows=true)，再发 0x01 二进制帧。
        // 此时不 resolve、不删除 pending；等二进制帧合并后一起 resolve。
        clearTimeout(entry.timer)
        entry.resultSnapshot = {
          id,
          status,
          data: rawData,
          error: msg.error,
          finishedAt: typeof msg.finishedAt === 'number' ? msg.finishedAt : Date.now(),
        }
        entry.screenshotFallbackTimer = setTimeout(() => {
          const current = pending.get(id)
          if (current === undefined || current.resultSnapshot === undefined) return
          pending.delete(id)
          current.screenshotFallbackTimer = undefined
          const { screenshotFollows: _ignored, ...restData } = current.resultSnapshot.data ?? {}
          current.resolve({
            instructionId: id,
            status: current.resultSnapshot.status,
            error: current.resultSnapshot.error,
            data: restData,
            finishedAt: current.resultSnapshot.finishedAt,
          })
          log(`instruction ${id}: screenshot binary frame did not arrive, resolved without image`)
        }, SCREENSHOT_FALLBACK_MS)
        return
      }
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.resolve({
        instructionId: id,
        status,
        data: msg.data,
        error: msg.error,
        finishedAt: typeof msg.finishedAt === 'number' ? msg.finishedAt : Date.now(),
      })
      return
    }
    if (type === 'event') {
      log(`device event: ${msg.event}`, msg.payload ?? {})
      if (personalAgent !== undefined) {
        // sourceId 以已认证的连接为准（不信任帧内自报），幂等键 (sourceId, eventId) 才可靠。
        Promise.resolve(personalAgent.handle({ ...msg, sourceId: deviceId }))
          .then((result) => {
            // ACK 只在事件被接受后回（持久化路径下即已落库）。处理失败不回 ACK，
            // 手机 outbox 会退避重发，PC 端按 (sourceId, eventId) 去重。
            if (result?.accepted !== true) return
            const ws = connections.get(deviceId)
            if (ws === undefined || ws.readyState !== 1) return
            try {
              ws.send(
                encodeTextFrame({
                  type: 'ack',
                  sourceId: result.event?.sourceId,
                  eventId: result.event?.eventId,
                  receivedAt: result.stored?.receivedAt,
                  duplicate: result.duplicate === true,
                }),
              )
            } catch {
              /* ACK 发送失败等同未收到：手机重发，落库幂等。 */
            }
          })
          .catch((error) => {
            log(`personal-agent: handle failed: ${error?.message ?? error}`)
          })
      }
      // 虚拟屏状态跟踪：绝不因跟踪器异常影响事件主流程（吞掉 + log）。
      try {
        shadow.ingest(msg)
      } catch (error) {
        log(`shadow-tracker: ingest failed: ${error?.message ?? error}`)
      }
    }
    // 手机端个人智能体页的数据面帧：连接已由 control-plane 鉴权，
    // 帧内自报 deviceId 一律忽略，统一使用已认证连接的 deviceId。
    if (type === 'personal_agent_state_request' || type === 'personal_agent_act') {
      if (mobilePersonalAgent === undefined) return
      Promise.resolve(mobilePersonalAgent.handleFrame(deviceId, msg))
        .catch((error) => {
          log(`mobile-personal-agent: ${type} failed: ${error?.message ?? error}`)
        })
    }
  }

  /** 设备离线：该设备所有 pending 指令 fail-closed */
  const onDeviceOffline = (deviceId) => {
    log(`control-plane: device ${deviceId} went offline, failing pending instructions`)
    for (const [id, entry] of pending) {
      if (entry.deviceId !== deviceId) continue
      clearTimeout(entry.timer)
      if (entry.screenshotFallbackTimer !== undefined) clearTimeout(entry.screenshotFallbackTimer)
      pending.delete(id)
      entry.resolve({
        instructionId: id,
        status: 'error',
        error: offlineError('device went offline'),
        finishedAt: Date.now(),
      })
    }
    heartbeats.delete(deviceId)
  }

  const handleClose = (deviceId, ws) => {
    // 只在关闭的正是当前连接时才清理（防止旧连接异步 close 误删顶替它的新连接）
    if (ws !== undefined && connections.get(deviceId) !== ws) {
      log(`control connection closed for stale device ${deviceId}, ignoring`)
      return
    }
    log(`control connection closed for device ${deviceId}`)
    connections.delete(deviceId)
    heartbeats.delete(deviceId)
    onDeviceOffline(deviceId)
  }

  const handleError = (deviceId, error, ws) => {
    log(`control ws error for ${deviceId}:`, error?.message ?? error)
    const current = connections.get(deviceId)
    if (current !== undefined && (ws === undefined || current === ws)) {
      try {
        current.close(1011, 'internal error')
      } catch {
        /* ignore */
      }
    }
  }

  /** 撤销设备时即时踢掉它的控制 WebSocket，并 fail-closed 该设备所有 pending 指令。 */
  const disconnectDevice = (deviceId) => {
    const ws = connections.get(deviceId)
    let closed = 0
    if (ws !== undefined) {
      connections.delete(deviceId)
      heartbeats.delete(deviceId)
      try {
        ws.close(1000, 'device revoked')
        closed = 1
      } catch {
        /* ignore */
      }
    }
    onDeviceOffline(deviceId)
    return closed
  }

  /** 处理新连接：一设备一连接，新连接顶替旧连接；重连回放 pending */
  const onConnection = (deviceId, ws) => {
    log(`control-plane: device ${deviceId} connected`)
    const old = connections.get(deviceId)
    // 先切换所有权，防止同步 close 或迟到消息影响新连接。
    connections.set(deviceId, ws)
    if (old !== undefined) {
      try {
        old.close(1000, 'replaced by new connection')
      } catch {
        /* ignore */
      }
      log(`control-plane: replaced old connection for device ${deviceId}`)
    }
    heartbeats.set(deviceId, { lastPing: Date.now() })
    ws.on('message', (data) => {
      if (connections.get(deviceId) === ws) handleMessage(deviceId, data)
    })
    // 绑定具体 ws，旧连接异步触发的 close/error 不得影响新连接（CASE_B）
    ws.on('close', () => handleClose(deviceId, ws))
    ws.on('error', (error) => handleError(deviceId, error, ws))

    // 重连回放：复用 replayPending 的过期清理/数量上限，按插入顺序逐条 send 容错。
    replayPending(deviceId, (frame) => ws.send(encodeTextFrame(frame)))
    // 隧道类可靠通知：通道恢复后冲刷离线期间暂存的通知。
    flushPendingNotifies()
  }

  // ---- 应用层心跳 ----
  let heartbeatTimer = null
  const startHeartbeat = () => {
    if (heartbeatTimer !== null) return
    heartbeatTimer = setInterval(() => {
      const now = Date.now()
      for (const [deviceId, ws] of connections) {
        if (ws.readyState !== 1) continue
        try {
          ws.send(encodeTextFrame({ type: 'ping' }))
        } catch {
          /* ignore */
        }
        const hb = heartbeats.get(deviceId)
        if (hb !== undefined && now - hb.lastPing > PING_TIMEOUT_MS) {
          log(`device ${deviceId} missed heartbeats, closing`)
          // close 握手在半开连接上可能一直等待；立即摘除并终止传输。
          handleClose(deviceId, ws)
          try {
            if (typeof ws.terminate === 'function') ws.terminate()
            else ws.close(1000, 'heartbeat timeout')
          } catch {
            /* ignore */
          }
        }
      }
    }, HEARTBEAT_INTERVAL_MS)
  }
  const stopHeartbeat = () => {
    if (heartbeatTimer === null) return
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }

  /**
   * 下发指令并等待结果。
   * 幂等：同一 instructionId 只注册一个 pending promise。
   * 超时：返回 { status:'timeout' }。
   * 离线：返回 { status:'error', error:{ code:'device_offline' } }。
   */
  const execute = (deviceId, instruction) => {
    // Verified replay must never fall back to another connected device: the
    // page signature was requested for one specific device only.
    if (instruction?.strictDeviceId === true) {
      const target = typeof deviceId === 'string' ? deviceId : ''
      const ws = target === '' ? undefined : connections.get(target)
      if (ws === undefined || ws.readyState !== 1) {
        return Promise.resolve({
          instructionId: instruction.instructionId ?? '',
          status: 'error',
          error: offlineError('verified replay requires the specified device to be online'),
          finishedAt: Date.now(),
        })
      }
    }
    const resolvedDeviceId = resolveDeviceId(deviceId)
    if (resolvedDeviceId === undefined) {
      return Promise.resolve({
        instructionId: instruction.instructionId ?? '',
        status: 'error',
        error: offlineError('no device connected'),
        finishedAt: Date.now(),
      })
    }
    const id = String(instruction.instructionId ?? '')
    const existing = pending.get(id)
    if (existing !== undefined) {
      log(`instruction ${id} already pending, reusing promise`)
      return existing.promise
    }
    const timeoutMs = typeof instruction.timeoutMs === 'number' && instruction.timeoutMs > 0 ? instruction.timeoutMs : 15_000
    const issuedAt = typeof instruction.issuedAt === 'number' ? instruction.issuedAt : Date.now()

    // 先创建 Promise 并保存 resolve，用于幂等复用（返回给并发调用方同一个 Promise）
    let settle
    const promise = new Promise((resolve) => {
      settle = resolve
    })

    // 检查连接
    const ws = connections.get(resolvedDeviceId)
    if (ws === undefined || ws.readyState !== 1) {
      settle({
        instructionId: id,
        status: 'error',
        error: offlineError('device not connected'),
        finishedAt: Date.now(),
      })
      return promise
    }

    // 发送指令
    const frame = {
      type: 'instruction',
      instructionId: id,
      sessionId: instruction.sessionId ?? '',
      deviceId: resolvedDeviceId,
      action: instruction.action,
      payload: instruction.payload ?? {},
      timeoutMs,
      issuedAt,
    }
    try {
      ws.send(encodeTextFrame(frame))
    } catch {
      settle({
        instructionId: id,
        status: 'error',
        error: offlineError('send failed'),
        finishedAt: Date.now(),
      })
      return promise
    }

    // 超时计时器
    const timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id)
        log(`instruction ${id} timed out after ${timeoutMs}ms`)
        settle({ instructionId: id, status: 'timeout', finishedAt: Date.now() })
      }
    }, timeoutMs)

    // 注册 pending：resolve 与 promise 指向同一个 Promise
    pending.set(id, {
      resolve: settle,
      timer,
      deviceId: resolvedDeviceId,
      createdAt: issuedAt,
      instruction: { ...instruction, timeoutMs, issuedAt },
      promise,
    })
    return promise
  }

  /**
   * 重连回放：按 pending 插入顺序回放未过期的指令，数量上限 REPLAY_LIMIT。
   * 兼容两种调用方式：
   *   - replayPending(deviceId)                  → 返回待重发指令数组（便于测试/检查）
   *   - replayPending(deviceId, send)            → 逐条调用 send(frame) 下发，符合 §8.1 签名
   * 指令已在手机侧按 instructionId 幂等去重（重复指令直接返回上次结果）。
   * @param {string} deviceId
   * @param {(frame: object) => void} [send]
   * @returns {Array<{ instructionId: string, instruction: object }>}
   */
  const replayPending = (deviceId, send) => {
    const { items, expired, skipped: skippedCandidates, capped } = collectReplayCandidates(deviceId)
    let skipped = skippedCandidates
    let sent = 0
    if (typeof send === 'function') {
      for (const item of items) {
        try {
          send(buildReplayFrame(deviceId, item))
          sent += 1
        } catch (err) {
          skipped += 1
          log('replay failed:', err?.message ?? err)
        }
      }
    }
    const replayed = typeof send === 'function' ? sent : items.length
    if (replayed + skipped + expired + capped > 0) {
      log(
        `control-plane: replayed ${replayed} pending instructions for ${deviceId} (skipped=${skipped}, expired=${expired}, capped=${capped})`,
      )
    }
    return items
  }

  /** pending 数量 */
  const pendingCount = () => pending.size

  /**
   * 升级处理器：edge.js 在 upgradeHandler 按 pathname 分流时调用。
   * 内部使用闭包中的 _wss（由 start 创建），鉴权后调用 wss.handleUpgrade。
   */
  const handleUpgrade = (req, socket, head) => {
    const device = auth(req)
    if (device === undefined) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nx-content-type-options: nosniff\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    const deviceId = device.deviceId
    log(`control-plane: upgrade request for device ${deviceId}`)
    if (_wss === null) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    _wss.handleUpgrade(req, socket, head, (ws) => onConnection(deviceId, ws))
  }

  /** 尝试处理 upgrade（按 pathname 分流），true 表示已处理 */
  const tryUpgrade = (req, socket, head) => {
    let pathname = '/'
    try {
      pathname = new URL(req.url ?? '/', 'http://placeholder').pathname
    } catch {
      pathname = '/'
    }
    if (pathname === '/plugins/dsh-mobile-bridge/control') {
      handleUpgrade(req, socket, head)
      return true
    }
    return false
  }

  /** 启动控制平面（创建 WS Server，需配合 edge 的 upgradeHandler 分流） */
  const start = () => {
    if (_wss !== null) return
    _wss = new WebSocketServer({ noServer: true })
    startHeartbeat()
    log('control-plane: started')
  }

  const getServer = () => _wss

  /** 停止控制平面 */
  const stop = () => {
    stopHeartbeat()
    for (const [, ws] of connections) {
      try {
        ws.close(1001, 'server shutting down')
      } catch {
        /* ignore */
      }
    }
    connections.clear()
    pending.clear()
    heartbeats.clear()
    if (_wss !== null) {
      _wss.close()
      _wss = null
    }
    log('control-plane: stopped')
  }

  /**
   * 向所有在线设备下发通道切换指令（双通道手动切换）。
   * 目标 base 的白名单校验由调用方（routes.js channelsOf）完成；这里只负责下发。
   * @returns {number} 已下发的在线设备数
   */
  const switchChannel = (base, label = '') => {
    let count = 0
    const frame = encodeTextFrame({ type: 'switch_channel', base, label })
    for (const [deviceId, ws] of connections) {
      if (ws.readyState !== 1) continue
      try {
        ws.send(frame)
        count += 1
        log(`control-plane: switch_channel sent to ${deviceId} -> ${base}`)
      } catch (err) {
        log('switch_channel send failed:', err?.message ?? err)
      }
    }
    return count
  }

  /**
   * PC 侧网络/通道变化广播：告知手机「通道列表可能已过期」，手机立即重拉
   * /channels.json 并重选路。典型场景：PC 换网/换 LAN IP、隧道地址变化、
   * 一键接入改 publicBase。不带 payload，手机端无需去重（重拉幂等）。
   * @returns {number} 已下发的在线设备数
   */
  const channelsChanged = () => {
    let count = 0
    const frame = encodeTextFrame({ type: 'channels_changed' })
    for (const [, ws] of connections) {
      if (ws.readyState !== 1) continue
      try {
        ws.send(frame)
        count += 1
      } catch (err) {
        log('channels_changed send failed:', err?.message ?? err)
      }
    }
    if (count > 0) log(`control-plane: channels_changed sent to ${count} device(s)`)
    return count
  }

  /**
   * 手机通知下发（会话完成 / 需要澄清 / 工具审批）。
   * 与 switch_channel 同一控制通道、同一条在线连接表；phone 端收到后弹系统通知并回 notify_ack。
   * `seq` 由宿主单调递增，手机用它去重（重连/重放时只多弹一次也不会重复弹）。
   * @returns {number} 已下发的在线设备数
   */
  const notifyPhone = (payload = {}) => {
    const title = typeof payload.title === 'string' ? payload.title.trim() : ''
    const body = typeof payload.body === 'string' ? payload.body.trim() : ''
    if (title === '' || body === '') return 0
    let count = 0
    const seq = notifySeq
    notifySeq += 1
    const frame = encodeTextFrame({
      type: 'notify',
      seq,
      kind: typeof payload.kind === 'string' ? payload.kind : 'session',
      title,
      body,
      sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
      notificationId: Number.isFinite(payload.notificationId) ? payload.notificationId : undefined,
      ongoing: payload.ongoing === true,
      timeoutMs: Number.isFinite(payload.timeoutMs) ? payload.timeoutMs : undefined,
      approvalId: typeof payload.approvalId === 'string' ? payload.approvalId.slice(0, 120) : undefined,
    })
    for (const [deviceId, ws] of connections) {
      if (ws.readyState !== 1) continue
      try {
        ws.send(frame)
        count += 1
        log(`control-plane: notify sent to ${deviceId} kind=${payload.kind ?? 'session'}`)
      } catch (err) {
        log('notify send failed:', err?.message ?? err)
      }
    }
    // 通知触达可能改变手机页要看的审批/运行/收件箱状态，顺手推一帧脱敏摘要。
    if (count > 0 && mobilePersonalAgent !== undefined) {
      try {
        mobilePersonalAgent.broadcastState?.()
      } catch (error) {
        log(`mobile-personal-agent: state broadcast failed: ${error?.message ?? error}`)
      }
    }
    return count
  }

  /**
   * C-12：定向通知（只发给指定在线设备的 system 事件）。
   * 撤销设备等「只应被当事设备收到」的提示用这里，而不是广播 notifyPhone——
   * 广播会把「你已被移除」误发给其他设备。离线设备返回 0（调用方自行决定是否补队列）。
   * @returns {number} 1 已送达 / 0 设备离线或载荷为空
   */
  const notifyDevice = (deviceId, payload = {}) => {
    const title = typeof payload.title === 'string' ? payload.title.trim() : ''
    const body = typeof payload.body === 'string' ? payload.body.trim() : ''
    if (title === '' || body === '' || typeof deviceId !== 'string') return 0
    const ws = connections.get(deviceId)
    if (ws === undefined || ws.readyState !== 1) return 0
    const frame = encodeTextFrame({
      type: 'notify',
      seq: notifySeq,
      kind: typeof payload.kind === 'string' ? payload.kind : 'system',
      title,
      body,
      sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
      notificationId: Number.isFinite(payload.notificationId) ? payload.notificationId : undefined,
      ongoing: payload.ongoing === true,
    })
    notifySeq += 1
    try {
      ws.send(frame)
      log(`control-plane: directed notify sent to ${deviceId} kind=${payload.kind ?? 'system'}`)
      return 1
    } catch (err) {
      log('directed notify send failed:', err?.message ?? err)
      return 0
    }
  }

  /**
   * 撤下手机上的通知卡片：notify 帧带 cancel=true，手机端按同一槽位推导规则
   * （notificationId 优先，否则 kind+sessionId 稳定散列）取消对应系统通知。
   * 用于 PC 侧静默撤回审批（探针 purge、桌面已先行结算），保持两端状态一致。
   * 广播给所有在线设备：卡片撤回是幂等操作，多设备同持同一会话卡片时都应撤下。
   * @returns {number} 已下发的在线设备数
   */
  const cancelPhoneNotification = (payload = {}) => {
    let count = 0
    const seq = notifySeq
    notifySeq += 1
    const frame = encodeTextFrame({
      type: 'notify',
      seq,
      kind: typeof payload.kind === 'string' ? payload.kind : 'approval',
      title: '',
      body: '',
      sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : undefined,
      notificationId: Number.isFinite(payload.notificationId) ? payload.notificationId : undefined,
      cancel: true,
    })
    for (const [deviceId, ws] of connections) {
      if (ws.readyState !== 1) continue
      try {
        ws.send(frame)
        count += 1
        log(`control-plane: notify-cancel sent to ${deviceId} kind=${payload.kind ?? 'approval'}`)
      } catch (err) {
        log('notify-cancel send failed:', err?.message ?? err)
      }
    }
    return count
  }

  /**
   * 可靠通知（看门狗等「必须送达」的系统通知专用）：
   * 手机通道本身正处故障（隧道被停 → WS 断开）时 `notifyPhone` 必然 0 送达——
   * 隧道类修复通知恰恰发生在这个窗口（C 场景实测 notificationId 2060 丢失）。
   * 这里补一层短队列：即时尝试，失败则暂存，设备重连后冲刷；同一 notificationId
   * 后到覆盖先到（Android 同槽替换），TTL 10 分钟、上限 20 条防积压。
   */
  const NOTIFY_RETRY_TTL_MS = 10 * 60 * 1000
  const NOTIFY_RETRY_MAX = 20
  // C-32：键是「槽号\0会话」而不是裸槽号——审批超时结算统一走 2101，离线期间多个会话
  // 的结算若只按槽号去重会互相覆盖、只剩最后一条。同槽同会话仍然后到覆盖先到。
  const pendingNotifies = new Map() // `${notificationId}\0${sessionId}` -> { payload, expiresAt }
  const notifyKeyOf = (id, sessionId) =>
    typeof sessionId === 'string' && sessionId !== '' ? `${id}\u0000${sessionId}` : String(id)

  const flushPendingNotifies = () => {
    if (pendingNotifies.size === 0) return
    const now = Date.now()
    for (const [key, item] of [...pendingNotifies.entries()]) {
      if (item.expiresAt <= now) {
        pendingNotifies.delete(key)
        log(`control-plane: pending notify ${key.replace('\u0000', '/')} expired, dropped`)
        continue
      }
      if (notifyPhone(item.payload) > 0) pendingNotifies.delete(key)
    }
  }

  const notifyPhoneReliable = (payload = {}) => {
    const title = typeof payload.title === 'string' ? payload.title.trim() : ''
    const body = typeof payload.body === 'string' ? payload.body.trim() : ''
    if (title === '' || body === '') return 0 // 空通知永不送达，不得进队列
    const count = notifyPhone(payload)
    if (count > 0) return count
    const id = Number.isFinite(payload.notificationId) ? payload.notificationId : `adhoc-${notifySeq}`
    const key = notifyKeyOf(id, payload.sessionId)
    if (pendingNotifies.size >= NOTIFY_RETRY_MAX) {
      const oldest = pendingNotifies.keys().next().value
      pendingNotifies.delete(oldest)
    }
    pendingNotifies.set(key, { payload, expiresAt: Date.now() + NOTIFY_RETRY_TTL_MS })
    log(`control-plane: notify ${id} queued for reconnect`)
    return 0
  }

  /**
   * 虚拟屏交还的默认动作（-32007 handoff_required）。
   *
   * 通道选择：`notifyPhone` 是本文件已有的下行通知通道（index.js 以
   * `send: (payload) => controlPlane.notifyPhone(payload)` 把宿主事件推成 App 系统通知）：
   * 同步、fire-and-forget、设备离线时返回 0，语义正好。刻意不用
   * `execute({action:'show_notification'})`——那条路要分配 instructionId、进 pending 表并等
   * 手机回 result 帧，而交还提醒是「发完就算」的通知，不该占一条指令的幂等/超时预算。
   * 通知槽固定 2050：不复用会话完成槽（2001）也不碰审批槽（2100），连续交还只替换同一条。
   * 绝不 throw：拿不到通道 / 发送失败都只是 log。
   */
  const SHADOW_HANDOFF_NOTIFICATION_ID = 2050
  const defaultShadowHandoff = async ({ verb, data, flags }) => {
    const hint = typeof data?.hint === 'string' && data.hint !== '' ? data.hint : 'activate_main_activity'
    const hit = ['secure', 'locked', 'foreground_sensitive'].filter((key) => data?.[key] === true)
    const triggered = hit.length > 0 ? hit.join('/') : flags ? Object.keys(flags).join('/') : 'unknown'
    log(`shadow-client: handoff_required verb=${verb} triggered_by=${triggered} hint=${hint}`)
    try {
      const count = notifyPhone({
        kind: 'shadow',
        title: '虚拟屏操作已交还',
        body: `后台在虚拟屏上执行「${verb}」时被判定为敏感状态（${triggered}），已交还主屏处理（${hint}）。请到手机上完成这一步。`,
        notificationId: SHADOW_HANDOFF_NOTIFICATION_ID,
      })
      if (count === 0) log('shadow-client: no online device, handoff notice logged only')
    } catch (error) {
      log(`shadow-client: handoff notify failed: ${error?.message ?? error}`)
    }
  }

  /**
   * 造一个虚拟屏客户端：tracker 默认复用本平面的事件流，onHandoff 默认走 notifyPhone。
   * @param {object} [options] 透传给 createShadowClient（rpc/port/token/host/timeoutMs/tracker/onHandoff）
   */
  const makeShadowClient = (options = {}) =>
    createShadowClient({
      ...options,
      tracker: options.tracker ?? shadow,
      onHandoff: options.onHandoff ?? defaultShadowHandoff,
    })

  return {
    handleUpgrade,
    tryUpgrade,
    register: onConnection,
    execute,
    disconnectDevice,
    onDeviceOffline,
    replayPending,
    pendingCount,
    switchChannel,
    channelsChanged,
    notifyPhone,
    notifyPhoneReliable,
    notifyDevice,
    cancelPhoneNotification,
    start,
    getServer,
    stop,
    getPersonalAgentState: () => personalAgent?.state() ?? { enabled: false },
    upsertPersonalAgentRule: (rule) => personalAgent?.upsertRule(rule),
    removePersonalAgentRule: (id) => personalAgent?.removeRule(id),
    setMobilePersonalAgent: (handler) => { mobilePersonalAgent = handler },
    onlineDeviceIds: () => [...connections.keys()].filter((id) => connections.get(id)?.readyState === 1),
    sendFrame: (deviceId, frame) => {
      const ws = connections.get(deviceId)
      if (ws === undefined || ws.readyState !== 1) return false
      try {
        ws.send(encodeTextFrame(frame))
        return true
      } catch {
        return false
      }
    },
    // 虚拟屏：当前交还 flag / 原始观测值 / 客户端工厂（默认复用本平面 tracker）
    shadowState: () => shadow.flags(),
    shadowSnapshot: () => shadow.snapshot(),
    makeShadowClient,
  }
}
