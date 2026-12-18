// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 宿主路由准入声明测试（dsh >= 0.2.3 的 webServer.register({ auth })）。
 *
 * 保护的行为：插件向宿主注册路由时显式声明每条路径的准入档位，且档位划分与
 * edge.js 的 requestHandler 一致 —— 只有配对入口与 PWA 安装期静态资源可以匿名到达，
 * 其余一律 'required'（宿主 owner Peer 门）。
 *
 * 可信的回归：分类写错是可观测的安全/可用性后果 ——
 * 该 required 的被标成 anonymous，等于把手机状态页、绑定密码、撤销接口暴露给未认证请求；
 * 该 anonymous 的被标成 required，手机直连时拿不到配对页（回到旧行为）。
 *
 * 现有覆盖为何不够：其余测试的 webServer 桩只取 handler，注册入参里的 auth 从未被断言。
 *
 * seam：lib/routes.js 的 registerRoutes 直接调用 ctx.webServer.register，桩捕获该入参即可，
 * 无需真实宿主。
 */
import assert from 'node:assert/strict'
import { registerRoutes, ROUTE_BASE } from '../lib/routes.js'

const log = () => undefined

const captureRoute = () => {
  let registered
  const ctx = {
    webServer: {
      register: (route) => {
        registered = route
        return () => undefined
      },
    },
  }
  const noop = () => undefined
  registerRoutes(ctx, {
    config: {
      maxDevices: 5,
      maxAppDevices: 1,
      maxWebDevices: 3,
      approvalTimeoutMs: 60_000,
      approvalTimeoutRemoteMs: 90_000,
      alwaysScope: 'session',
      tunnelMode: 'quick',
      tunnelEnabled: false,
    },
    pairing: { authenticate: () => undefined, list: () => [], revoke: () => false, revokeAll: () => 0, issue: async () => ({}) },
    hub: { pending: () => [], subscribe: () => noop, disconnectDevice: () => undefined },
    bridge: { pendingCount: () => 0, pending: () => [], replayRequests: noop, decide: () => ({ ok: false }) },
    always: { list: () => [], revoke: () => true },
    store: { read: async () => null, write: async () => undefined },
    log,
    getPublicBase: async () => 'http://127.0.0.1:8787',
    getLaunchUrl: () => undefined,
    getEdgeStatus: () => ({}),
    tunnel: undefined,
    hostLogin: undefined,
    controlPlane: { disconnectDevice: () => 0 },
    clientHello: { count: 0 },
    setPublicBase: noop,
    rebuildTunnel: async () => undefined,
    notify: { getChannels: () => ({}), setChannel: () => ({ ok: true }), dispatch: noop },
    pairLimiter: () => true,
    binding: { ensure: noop, read: () => ({ password: 'x' }), write: noop },
    quickLink: undefined,
    agentRouter: undefined,
  })
  assert.ok(registered, 'registerRoutes 必须向宿主注册路由')
  return registered
}

const authFor = (suffix) => {
  const route = captureRoute()
  const url = new URL(`http://127.0.0.1:8788${ROUTE_BASE}${suffix}`)
  return route.auth({ url })
}

const ANONYMOUS = [
  ['/pair', '配对入口页'],
  ['/pair/', '配对入口（带尾斜杠）'],
  ['/pair/qr', '配对二维码 PNG'],
  ['/pair/redeem', '密码兑换'],
  ['/manifest.webmanifest', 'PWA 安装清单'],
  ['/icon-192.png', 'PWA 图标 192'],
  ['/icon-512.png', 'PWA 图标 512'],
  ['/apple-touch-icon.png', 'iOS 主屏图标'],
]

for (const [suffix, label] of ANONYMOUS) {
  const policy = authFor(suffix)
  assert.equal(policy, 'anonymous', `${ROUTE_BASE}${suffix}（${label}）应声明 anonymous，实际 ${policy}`)
}

const REQUIRED = [
  ['/', '手机工作台首页'],
  ['/state', '会话状态'],
  ['/binding', '绑定密码'],
  ['/devices', '已配对设备列表'],
  ['/devices/revoke-all', '撤销全部设备'],
  ['/connection/repair', '一键修复'],
  ['/shell.js', '工作台脚本'],
  ['/locale/zh-CN.json', '语言包'],
  ['/api/phone/screenshot', '手机截图'],
  ['/pairings', '易混淆前缀：不是 /pair/ 子路径'],
  ['/pair-x', '易混淆前缀：不是 /pair/ 子路径'],
  ['/manifest.json', '非清单文件名，不在匿名白名单'],
]

for (const [suffix, label] of REQUIRED) {
  const policy = authFor(suffix)
  assert.equal(policy, 'required', `${ROUTE_BASE}${suffix}（${label}）应声明 required，实际 ${policy}`)
}

{
  // 路径穿越在 URL 解析期就被归一化，不能靠 .. 逃进 /pair 的匿名豁免
  const route = captureRoute()
  const url = new URL(`http://127.0.0.1:8788${ROUTE_BASE}/pair/../binding`)
  assert.equal(url.pathname, `${ROUTE_BASE}/binding`)
  assert.equal(route.auth({ url }), 'required', '归一化后的 /binding 必须 required')
}

{
  // 前缀之外的路径（宿主路由表匹配不到，但声明要保守）
  const route = captureRoute()
  const url = new URL('http://127.0.0.1:8788/plugins/other/pair')
  assert.equal(route.auth({ url }), 'required', 'BASE 之外的路径必须 required')
}

{
  // 缺少 request.url 时不得默认放行
  const route = captureRoute()
  assert.equal(route.auth({}), 'required', '拿不到 pathname 时必须 required')
  assert.equal(route.auth(undefined), 'required', '无入参时必须 required')
}

{
  const route = captureRoute()
  assert.equal(route.kind, 'prefix', '注册形态仍是 prefix 挂载')
  assert.equal(route.path, ROUTE_BASE, '注册路径不变')
  assert.equal(typeof route.auth, 'function', 'auth 必须是宿主支持的函数形态（按请求分类）')
  assert.equal(typeof route.handler, 'function', 'handler 照常注册')
}
