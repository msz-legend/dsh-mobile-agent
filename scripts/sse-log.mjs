import { appendFileSync } from 'node:fs'

const url = process.argv[2] || 'http://127.0.0.1:52797/plugins/dsh-mobile-bridge/events'
const out = process.argv[3]
const res = await fetch(url, { headers: { accept: 'text/event-stream' } })
console.error('status', res.status)
for await (const chunk of res.body) {
  const text = new TextDecoder().decode(chunk)
  process.stdout.write(text)
  if (out) appendFileSync(out, text)
}
