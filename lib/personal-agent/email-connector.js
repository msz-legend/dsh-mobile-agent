// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 只读邮件连接器（PRD M1-F5 / M6-F6）：IMAP 轮询未读邮件的头部。
 *
 * 只读约束写死在协议子集里：
 * - 用 EXAMINE 而不是 SELECT：不改变邮箱的选中/会话状态；
 * - 取正文头部只用 BODY.PEEK[]：不写 \Seen 标志，轮询不会把邮件"读掉"；
 * - 只支持 LOGIN/LOGOUT/NOOP，没有 STORE/APPEND/COPY/DELETE 任何写命令；
 * - 不抓取附件与正文全文，事件只携带头部元数据（发件人/主题/时间），
 *   隐私分级固定 metadata，正文永远不会因为这个连接器落盘或进模型。
 *
 * 凭据：password 走 secret 解析（env:NAME / secret:NAME），配置里不存明文。
 * 明文 LOGIN 只允许 TLS 连接或 loopback 主机（本地代理），其他一律拒绝。
 */

import { createConnection as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'
import { createHash } from 'node:crypto'

const MAX_HEADERS_PER_POLL = 50
const MAX_HEADER_BYTES = 16 * 1024
const COMMAND_TIMEOUT_MS = 15_000

const decodeHeader = (raw) => String(raw ?? '')
  // RFC 2047 编码词（=?UTF-8?B?...?= / =?..?Q?...?=）常见于主题与发件人。
  .replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset, encoding, data) => {
    try {
      if (encoding.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString('utf8')
      const bytes = data.replace(/_/g, ' ').split('=')
        .map((part, index) => (index === 0 ? part : String.fromCharCode(parseInt(part.slice(0, 2), 16)) + part.slice(2).replace(/[\r\n]+/g, '')))
        .join('')
      return Buffer.from(bytes, 'binary').toString('utf8')
    } catch {
      return data
    }
  })
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 300)

/** 从 HEADER 段解析最少必要字段；大小写不敏感，重复头取第一个。 */
export function parseEmailHeaders(headerText) {
  const flat = String(headerText).replace(/\r\n[ \t]/g, ' ').replace(/^[ \t\r\n]+/, '')
  const take = (name) => {
    const match = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(flat)
    return match === null ? '' : decodeHeader(match[1])
  }
  const dateRaw = take('date')
  const parsed = Date.parse(dateRaw)
  return {
    from: take('from').slice(0, 400),
    subject: take('subject').slice(0, 400),
    messageId: take('message-id').slice(0, 255),
    occurredAt: Number.isFinite(parsed) ? parsed : null,
  }
}

const stripLiteral = (line) => line.replace(/\{\d+\}$/, '')

/**
 * 最小 IMAP 客户端：顺序发送带标签命令，收集未标签响应。
 * transport 注入以便单测；生产用 tls（993/STARTTLS 之外的能力不实现）。
 */
export function createImapClient({
  host,
  port,
  tls = true,
  user,
  password,
  mailbox = 'INBOX',
  timeoutMs = COMMAND_TIMEOUT_MS,
  connectImpl = null,
  log = () => {},
} = {}) {
  if (typeof host !== 'string' || host === '') throw Object.assign(new Error('email-host-required'), { code: 'email-host-required' })
  if (typeof user !== 'string' || user === '') throw Object.assign(new Error('email-user-required'), { code: 'email-user-required' })
  if (typeof password !== 'string' || password === '') throw Object.assign(new Error('email-password-required'), { code: 'email-password-required' })
  const numPort = Number(port) ?? 993
  const finalPort = Number.isFinite(numPort) && numPort > 0 && numPort <= 65_535 ? Math.floor(numPort) : 993
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  if (tls !== true && !isLoopback) {
    // 明文 IMAP 会泄露凭据：只允许本地代理场景。
    throw Object.assign(new Error('email-insecure-host'), { code: 'email-insecure-host' })
  }
  const mailboxName = typeof mailbox === 'string' && /^[A-Za-z0-9._\- ]{1,64}$/.test(mailbox) ? mailbox : 'INBOX'
  const quote = (value) => `"${String(value).replace(/[\\"]/g, '\\$&')}"`

  const open = async () => {
    if (connectImpl !== null) return connectImpl()
    const options = { host, port: finalPort, servername: isLoopback ? undefined : host }
    const socket = tls === true ? tlsConnect(options) : netConnect(options)
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error)
      socket.once(tls === true ? 'secureConnect' : 'connect', () => {
        socket.removeListener('error', onError)
        resolve()
      })
      socket.once('error', onError)
    })
    return socket
  }

  return {
    /**
     * 轮询一次未读邮件头部。返回 [{ uid, from, subject, occurredAt, digest }]。
     * 任何协议错误都以 reject(code) 结束并销毁连接，不留半开状态。
     */
    fetchUnreadHeaders: async () => {
      const socket = await open()
      let buffer = Buffer.alloc(0)
      let tagSeq = 0
      const waiters = []
      let greetingSeen = false
      let settledError = null
      const fail = (error) => {
        settledError = error
        for (const waiter of waiters.splice(0)) waiter.reject(error)
      }
      const handleLine = (line) => {
        if (!greetingSeen && line.startsWith('* OK')) {
          greetingSeen = true
          return
        }
        const waiter = waiters[0]
        if (waiter === undefined) return // 无人等待：只可能是残留，忽略
        waiter.lines.push(line)
        const tagMatch = new RegExp(`^${waiter.tag} (OK|NO|BAD)\\b`, 'i').exec(line)
        if (tagMatch !== null) {
          waiters.shift()
          if (tagMatch[1] === 'OK') waiter.resolve(waiter.lines)
          else {
            const code = tagMatch[1] === 'NO' ? 'email-command-rejected' : 'email-command-bad'
            waiter.reject(Object.assign(new Error(`${code}: ${line.slice(0, 160)}`), { code }))
          }
        } else if (line.startsWith('* BAD')) {
          waiters.shift()
          waiter.reject(Object.assign(new Error(`email-protocol-error: ${line.slice(0, 160)}`), { code: 'email-protocol-error' }))
        }
      }
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')])
        for (;;) {
          const newline = buffer.indexOf('\r\n')
          if (newline === -1) break
          const head = buffer.subarray(0, newline).toString('latin1')
          const lit = /\{(\d+)\}$/.exec(head)
          if (lit !== null) {
            // 字面量长度按字节计：先确认整段 N 字节都在缓冲区，再一次性切出，避免按字符数错位。
            const size = Number(lit[1])
            const end = newline + 2 + size
            if (buffer.length < end) break
            const merged = `${stripLiteral(head)} ${buffer.subarray(newline + 2, end).toString('utf8')}`
            buffer = buffer.subarray(end)
            if (buffer.length >= 2 && buffer[0] === 13 && buffer[1] === 10) buffer = buffer.subarray(2)
            if (merged.length > MAX_HEADER_BYTES + 512) {
              fail(Object.assign(new Error('email-line-too-long'), { code: 'email-protocol-error' }))
              socket.destroy()
              return
            }
            handleLine(merged)
            continue
          }
          buffer = buffer.subarray(newline + 2)
          if (head.length > MAX_HEADER_BYTES + 512) {
            fail(Object.assign(new Error('email-line-too-long'), { code: 'email-protocol-error' }))
            socket.destroy()
            return
          }
          handleLine(head)
        }
      })
      socket.on('error', (error) => fail(Object.assign(new Error(`email-connection-error: ${error.message}`), { code: 'email-connection-error' })))
      socket.on('close', () => fail(Object.assign(new Error('email-connection-closed'), { code: 'email-connection-closed' })))

      const send = (cmd) => {
        if (settledError !== null) return Promise.reject(settledError)
        const tag = `A${(tagSeq += 1)}`
        return new Promise((resolve, reject) => {
          const waiter = { tag, lines: [], resolve, reject }
          waiters.push(waiter)
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter)
            if (index !== -1) waiters.splice(index, 1)
            reject(Object.assign(new Error('email-timeout'), { code: 'email-timeout' }))
            socket.destroy()
          }, timeoutMs)
          waiter.resolve = (lines) => {
            clearTimeout(timer)
            resolve(lines)
          }
          waiter.reject = (error) => {
            clearTimeout(timer)
            reject(error)
          }
          socket.write(`${tag} ${cmd}\r\n`)
        })
      }

      try {
        if (!greetingSeen) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Object.assign(new Error('email-timeout'), { code: 'email-timeout' })), timeoutMs)
            socket.once('data', () => {
              clearTimeout(timer)
              resolve()
            })
          })
        }
        if (tls !== true && isLoopback) {
          log('email: plaintext login restricted to loopback proxy')
        }
        await send(`LOGIN ${quote(user)} ${quote(password)}`)
        try {
          await send(`EXAMINE ${quote(mailboxName)}`)
          const search = await send('UID SEARCH UNSEEN')
          const uidLine = search.filter((line) => /^\* SEARCH( .*)?$/.test(line)).at(-1) ?? ''
          const uids = uidLine.split(/\s+/).slice(1).filter((token) => /^\d+$/.test(token)).slice(-MAX_HEADERS_PER_POLL)
          const results = []
          for (const uid of uids) {
            const fetch = await send(`UID FETCH ${uid} (BODY.PEEK[HEADER])`)
            for (const line of fetch) {
              // 字面量拼回后 HEADER 段含内部换行，需要 [\s\S] 捕获。
              const match = /^\* \d+ FETCH .*BODY\[HEADER[^\]]*\][ \t]*([\s\S]*)$/i.exec(line)
              if (match === null) continue
              const headers = parseEmailHeaders(match[1])
              const eventId = headers.messageId !== ''
                ? createHash('sha256').update(headers.messageId).digest('hex').slice(0, 24)
                : `uid-${uid}`
              results.push({ uid: Number(uid), ...headers, eventId })
            }
          }
          await send('LOGOUT').catch(() => {})
          return results
        } finally {
          // LOGOUT 已发或失败都不留连接
        }
      } finally {
        socket.destroy()
      }
    },
  }
}

/**
 * 门面接线：把 IMAP 未读头部投成外部事件（kind 'email-unread'，隐私 metadata）。
 * fetcher 注入便于单测。
 */
export function createEmailConnector({ client, agent, sourceId = 'email-inbox', log = () => {} } = {}) {
  if (client === null || typeof client !== 'object' || typeof client.fetchUnreadHeaders !== 'function') {
    throw Object.assign(new Error('email-client-required'), { code: 'email-client-required' })
  }
  if (agent === null || typeof agent !== 'object' || typeof agent.ingestExternal !== 'function') {
    throw Object.assign(new Error('email-agent-required'), { code: 'email-agent-required' })
  }
  const poll = async () => {
    let messages
    try {
      messages = await client.fetchUnreadHeaders()
    } catch (error) {
      return { ok: false, error: error?.code ?? 'email-error', detail: String(error?.message ?? error).slice(0, 200) }
    }
    let ingested = 0
    let duplicate = 0
    let failed = 0
    for (const message of messages) {
      const result = await agent.ingestExternal({
        sourceId,
        eventId: message.eventId,
        kind: 'email-unread',
        occurredAt: message.occurredAt ?? Date.now(),
        privacyClass: 'metadata',
        payload: {
          from: message.from,
          title: message.subject,
          text: '',
          uid: message.uid,
        },
      })
      if (result.accepted === true) {
        ingested += 1
        if (result.duplicate === true) duplicate += 1
      } else failed += 1
    }
    log(`email poll: ${messages.length} headers, ${ingested} ingested, ${duplicate} duplicate, ${failed} failed`)
    return { ok: true, fetched: messages.length, ingested, duplicate, failed }
  }
  return { poll }
}
