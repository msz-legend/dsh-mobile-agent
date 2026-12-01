// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'

// A TCP peer accepts the connection but never completes TLS, reproducing a
// stalled handshake without contacting the real notification provider.
const sockets = new Set()
const server = net.createServer((socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const script = `
  import tls from 'node:tls'
  import net from 'node:net'
  import { sendChannelNotification } from './lib/push.js'
  tls.connect = () => net.connect(${port}, '127.0.0.1')
  const result = await sendChannelNotification('wecomaibot',
    { botId: 'test', secret: 'test', chatId: 'test' },
    { title: 't', body: 'b', url: 'u' })
  if (result.ok || !result.error?.includes('timeout')) process.exitCode = 2
  setTimeout(() => console.log('survived handshake timeout'), 50)
`
try {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  child.stdout.on('data', (data) => { output += data })
  child.stderr.on('data', (data) => { output += data })
  const watchdog = setTimeout(() => child.kill(), 16000)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  clearTimeout(watchdog)
  assert.equal(code, 0, `notification timeout must not crash the host: ${output}`)
  assert.match(output, /survived handshake timeout/)
  console.log('ok  stalled WebSocket handshake returns failure without crashing')
} finally {
  for (const socket of sockets) socket.destroy()
  await new Promise((resolve) => server.close(resolve))
}
