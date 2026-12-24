// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors
import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'

import { parseEmailHeaders, createImapClient, createEmailConnector } from '../lib/personal-agent/email-connector.js'
import { BUILTIN_CONNECTORS } from '../lib/personal-agent/connector-registry.js'

const MSG1_HEADERS = [
  'From: =?UTF-8?B?5byg5LiJ?= <alice@example.com>',
  'Subject: =?UTF-8?Q?Re=3A_=E4=BC=9A=E8=AE=AE=E7=BA=AA=E8=A6=81?=',
  'Date: Wed, 24 Dec 2025 09:30:00 +0800',
  'Message-ID: <m101@mail.example>',
  '',
  '',
].join('\r\n')

// 第二封的主题直接是 UTF-8 原文：字面量字节数大于字符数，专门验证按字节切分。
const MSG2_HEADERS = [
  'From: bob@example.com',
  'Subject: 会议邀请 第二封',
  'Date: not-a-date',
  '',
  '',
].join('\r\n')

function startFakeImap({ mode = 'ok' } = {}) {
  const commands = []
  const server = net.createServer((socket) => {
    socket.write('* OK fake imap ready\r\n')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      for (;;) {
        const newline = buffer.indexOf('\r\n')
        if (newline === -1) break
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 2)
        const match = /^(A\d+) (.+)$/.exec(line)
        if (match === null) continue
        const [, tag, cmd] = match
        commands.push(cmd)
        if (mode === 'authfail' && cmd.startsWith('LOGIN')) {
          socket.write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
        } else if (cmd.startsWith('LOGIN')) {
          socket.write(`${tag} OK LOGIN completed\r\n`)
        } else if (cmd.startsWith('EXAMINE')) {
          socket.write(`* 2 EXISTS\r\n* 0 RECENT\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        } else if (/^UID SEARCH UNSEEN$/.test(cmd)) {
          socket.write(`* SEARCH 101 102\r\n${tag} OK SEARCH completed\r\n`)
        } else if (/^UID FETCH (\d+) /.test(cmd)) {
          const uid = /^UID FETCH (\d+) /.exec(cmd)[1]
          const headers = uid === '101' ? MSG1_HEADERS : MSG2_HEADERS
          socket.write(`* 1 FETCH (UID ${uid} FLAGS (\\Seen) BODY[HEADER] {${Buffer.byteLength(headers, 'utf8')}}\r\n${headers}\r\n)\r\n${tag} OK FETCH completed\r\n`)
        } else if (cmd.startsWith('LOGOUT')) {
          socket.write(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`)
          socket.end()
        } else {
          socket.write(`${tag} BAD unknown command\r\n`)
        }
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      commands,
      close: () => new Promise((done) => server.close(done)),
    }))
  })
}

const makeClient = (port, options = {}) => createImapClient({
  host: '127.0.0.1',
  port,
  tls: false,
  user: 'agent@mail.example',
  password: 'app-password',
  ...options,
})

test('parseEmailHeaders 解码 MIME 词并展开折行，非法日期给 null', () => {
  const parsed = parseEmailHeaders(
    'From: =?UTF-8?B?5byg5LiJ?= <alice@example.com>\r\nSubject: 续行\r\n\t拼合测试\r\nDate: Wed, 24 Dec 2025 09:30:00 +0800\r\n',
  )
  assert.equal(parsed.from, '张三 <alice@example.com>')
  assert.equal(parsed.subject, '续行 拼合测试')
  assert.equal(parsed.occurredAt, Date.parse('Wed, 24 Dec 2025 09:30:00 +0800'))
  assert.equal(parsed.messageId, '')
  assert.equal(parseEmailHeaders('Date: bogus\r\n').occurredAt, null)
})

test('IMAP 轮询取回未读头部，Message-ID 哈希与 UID 兜底两种 eventId', async () => {
  const server = await startFakeImap()
  try {
    const client = makeClient(server.port)
    const messages = await client.fetchUnreadHeaders()
    assert.equal(messages.length, 2)
    assert.match(messages[0].eventId, /^[a-f0-9]{24}$/)
    assert.equal(messages[0].subject, 'Re: 会议纪要')
    assert.equal(messages[0].from, '张三 <alice@example.com>')
    assert.equal(messages[0].occurredAt, Date.parse('Wed, 24 Dec 2025 09:30:00 +0800'))
    assert.equal(messages[1].eventId, 'uid-102')
    assert.equal(messages[1].subject, '会议邀请 第二封')
    assert.equal(messages[1].occurredAt, null)
  } finally {
    await server.close()
    await once(process, 'beforeExit').catch(() => {})
  }
})

test('连接器只走只读命令子集：无 SELECT/STORE/APPEND/EXPUNGE，全部 FETCH 用 BODY.PEEK', async () => {
  const server = await startFakeImap()
  try {
    await makeClient(server.port).fetchUnreadHeaders()
    const joined = server.commands.join('\n')
    assert.ok(!/\bSELECT\b/i.test(joined))
    assert.ok(!/\b(STORE|APPEND|COPY|EXPUNGE|DELETE)\b/i.test(joined))
    const fetches = server.commands.filter((cmd) => cmd.startsWith('UID FETCH'))
    assert.equal(fetches.length, 2)
    for (const cmd of fetches) assert.ok(cmd.includes('BODY.PEEK[HEADER]'), cmd)
    assert.ok(server.commands.some((cmd) => cmd.startsWith('EXAMINE')))
  } finally {
    await server.close()
  }
})

test('登录被拒时以 email-command-rejected 结束，poll 返回错误码', async () => {
  const server = await startFakeImap({ mode: 'authfail' })
  try {
    const connector = createEmailConnector({
      client: makeClient(server.port),
      agent: { ingestExternal: async () => ({ accepted: true }) },
    })
    const result = await connector.poll()
    assert.equal(result.ok, false)
    assert.equal(result.error, 'email-command-rejected')
  } finally {
    await server.close()
  }
})

test('poll 投递头部为 email-unread 外部事件，正文不落盘，重复轮询计 duplicate', async () => {
  const server = await startFakeImap()
  try {
    const seen = []
    const agent = {
      ingestExternal: async (event) => {
        const duplicate = seen.some((item) => item.sourceId === event.sourceId && item.eventId === event.eventId)
        seen.push(event)
        return { accepted: true, duplicate }
      },
    }
    const connector = createEmailConnector({ client: makeClient(server.port), agent })
    const first = await connector.poll()
    assert.deepEqual({ ...first, fetched: first.fetched }, { ok: true, fetched: 2, ingested: 2, duplicate: 0, failed: 0 })
    assert.equal(seen[0].kind, 'email-unread')
    assert.equal(seen[0].sourceId, 'email-inbox')
    assert.equal(seen[0].privacyClass, 'metadata')
    assert.equal(seen[0].payload.text, '')
    assert.equal(seen[0].payload.title, 'Re: 会议纪要')
    assert.equal(seen[0].payload.from, '张三 <alice@example.com>')
    assert.equal(seen[0].occurredAt, Date.parse('Wed, 24 Dec 2025 09:30:00 +0800'))
    // 无 Date 头的消息落到轮询时刻。
    assert.ok(Number.isFinite(seen[1].occurredAt))
    const second = await connector.poll()
    assert.equal(second.ingested, 2)
    assert.equal(second.duplicate, 2)
  } finally {
    await server.close()
  }
})

test('明文 LOGIN 只允许 loopback；凭据缺失即拒配置', () => {
  assert.throws(
    () => createImapClient({ host: 'mail.example.com', tls: false, user: 'u', password: 'p' }),
    /email-insecure-host/,
  )
  assert.throws(() => createImapClient({ user: 'u', password: 'p' }), /email-host-required/)
  assert.throws(() => createImapClient({ host: '127.0.0.1', password: 'p' }), /email-user-required/)
  assert.throws(() => createImapClient({ host: '127.0.0.1', user: 'u' }), /email-password-required/)
})

test('email-imap 以只读能力登记进连接器注册表', () => {
  const entry = BUILTIN_CONNECTORS.find((item) => item.id === 'email-imap')
  assert.ok(entry)
  assert.equal(entry.kind, 'email')
  assert.deepEqual(entry.capabilities, ['read'])
  assert.equal(entry.risk, 'read')
  assert.equal(entry.credentials.required, true)
})
