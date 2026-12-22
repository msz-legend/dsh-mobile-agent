// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * cloudflared 模块级行为测试：
 *   1. parseTunnelUrl 对真实日志形态的解析（stdout / stderr / 混合噪声 / 无 URL）；
 *   2. createCloudflared 在二进制不可用时的状态（不抛错、lastError 有记录、running=false）；
 *   3. 未启用时 start() 是 no-op。
 */
import assert from 'node:assert/strict'
import {
  parseTunnelUrl,
  createCloudflared,
  tunnelSpawnPlan,
  tunnelUrlChangedEvent,
  tunnelRestartEvent,
  tunnelProtocolFallbackEvent,
  tunnelRecoveredEvent,
} from '../lib/cloudflared.js'

const SAMPLE_LOG = [
  '2026-10-31T12:00:00Z INF +--------------------------------------------------------------------------------------------+',
  '2026-10-31T12:00:00Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |',
  '2026-10-31T12:00:00Z INF |  https://wild-cat-dog-1234.trycloudflare.com                                                |',
  '2026-10-31T12:00:00Z INF +--------------------------------------------------------------------------------------------+',
].join('\n')

// 1. 解析（含真实日志形态与服务端点排除）
assert.equal(parseTunnelUrl(SAMPLE_LOG), 'https://wild-cat-dog-1234.trycloudflare.com')
assert.equal(parseTunnelUrl('noise before https://abc-def-ghi.trycloudflare.com trailing'), 'https://abc-def-ghi.trycloudflare.com')
// cloudflared 申请隧道时先打 api 端点，不是隧道地址（真机实测踩过）
assert.equal(parseTunnelUrl('INF Requesting new quick Tunnel on https://api.trycloudflare.com'), undefined)
assert.equal(parseTunnelUrl('https://www.trycloudflare.com https://update.trycloudflare.com'), undefined)
// api 端点在前、真地址在后：取第一个非服务端点
assert.equal(
  parseTunnelUrl('POST https://api.trycloudflare.com/tunnel -> https://a-b-c.trycloudflare.com'),
  'https://a-b-c.trycloudflare.com',
)
assert.equal(parseTunnelUrl('https://example.com is not a tunnel'), undefined)
assert.equal(parseTunnelUrl(''), undefined)
assert.equal(parseTunnelUrl(undefined), undefined)
console.log('parseTunnelUrl: ok')

// 2. 二进制不可用：不抛错，状态如实
{
  const logs = []
  const tunnel = createCloudflared({
    config: { tunnelEnabled: true, tunnelMode: 'quick', tunnelToken: '', tunnelBin: 'definitely-not-a-real-binary-8f3a' },
    targetPort: 8787,
    log: (...parts) => logs.push(parts.join(' ')),
  })
  const state = await tunnel.start()
  assert.equal(state.running, false)
  assert.equal(state.enabled, true)
  assert.equal(state.url, undefined)
  assert.ok(typeof state.lastError === 'string' && state.lastError.length > 0, 'lastError should be recorded')
  // C-11a：状态携带本地化安装指引（zh/en 双语，设置页直接展示）
  assert.equal(state.binaryMissing, true)
  assert.equal(typeof state.installHint?.zh, 'string')
  assert.equal(typeof state.installHint?.en, 'string')
  assert.match(state.installHint.zh, /winget install Cloudflare\.cloudflared/)
  await tunnel.stop()
  console.log('unavailable binary handled: ok ->', state.lastError.slice(0, 60))
}

// 3. 未启用：start() no-op
{
  const tunnel = createCloudflared({
    config: { tunnelEnabled: false, tunnelMode: 'quick', tunnelToken: '', tunnelBin: 'cloudflared' },
    targetPort: 8787,
    log: () => {},
  })
  const state = await tunnel.start()
  assert.equal(state.running, false)
  assert.equal(state.enabled, false)
  assert.equal(state.lastError, undefined)
  await tunnel.stop()
  console.log('disabled no-op: ok')
}

console.log('cloudflared tests passed')

// 4) C-5b：token 模式 token 只进 env，绝不进 argv
{
  const plan = tunnelSpawnPlan({ tunnelMode: 'token', tunnelToken: 'sekret-token', tunnelProtocol: 'quic', protocolOverride: undefined, targetPort: 8787 })
  assert.equal(plan.args.includes('--token'), false, 'token 不得出现在 argv')
  assert.equal(plan.args.includes('sekret-token'), false, 'token 值不得出现在 argv')
  assert.deepEqual(plan.args, ['tunnel', '--no-autoupdate', '--protocol', 'quic', 'run'])
  assert.equal(plan.env.TUNNEL_TOKEN, 'sekret-token')
  const quick = tunnelSpawnPlan({ tunnelMode: 'quick', tunnelToken: '', tunnelProtocol: '', protocolOverride: 'http2', targetPort: 8123 })
  assert.deepEqual(quick.args, ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', 'http://127.0.0.1:8123'])
  assert.deepEqual(quick.env, {})
  console.log('token via TUNNEL_TOKEN env (never argv): ok')
}

// 5) C-3/C-7：通知事件纯函数形状
{
  const changed = tunnelUrlChangedEvent({ previousUrl: 'https://old.trycloudflare.com', url: 'https://new.trycloudflare.com' })
  assert.equal(changed.kind, 'system')
  assert.match(changed.body, /https:\/\/new\.trycloudflare\.com/)
  assert.match(changed.body, /old\.trycloudflare\.com.*已失效/)
  assert.match(changed.body, /no longer valid/)

  const restart = tunnelRestartEvent({ code: 1, signal: null, delayMs: 4000 })
  assert.equal(restart.kind, 'system')
  assert.match(restart.body, /4 秒后自动重启/)
  assert.match(restart.body, /restart in 4s/)

  const fallback = tunnelProtocolFallbackEvent()
  assert.equal(fallback.kind, 'system')
  assert.match(fallback.body, /http2/)
  assert.match(fallback.body, /QUIC/)

  const recovered = tunnelRecoveredEvent({ url: 'https://x.trycloudflare.com' })
  assert.equal(recovered.kind, 'system')
  assert.match(recovered.body, /隧道重新可达/)
  assert.match(recovered.body, /reachable again/)
  console.log('tunnel notify event shapes: ok')
}
