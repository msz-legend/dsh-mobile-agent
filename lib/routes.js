// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 插件 HTTP 路由：挂在宿主 webServer 的 `/plugins/dsh-mobile-bridge` 前缀下。
 *
 * 为什么挂在宿主而不是 edge：桌面页面（127.0.0.1:56915）也要能读配对信息、
 * 也要能显示审批卡片；挂在宿主上，桌面是 loopback 直连、手机经 edge 反代，
 * 两边共用同一套路由，不需要 CORS，也不需要第二个鉴权面。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { iconPng, manifestJson, serviceWorkerJs } from './pwa.js'
import {
  tailscaleStatus,
  tailscaleLogin,
  tailscaleEnableFunnel,
  tailscaleDisableFunnel,
  tailscaleInstall,
} from './tailscale.js'
import {
  readTunnelFile,
  writeTunnelFile,
  validateCloudflareSetup,
  detectCloudflared,
  probePublic,
  cloudflaredServiceStatus,
  cloudflaredServiceInstall,
  cloudflaredServiceUninstall,
} from './cloudflare-setup.js'
import { detectSakuraBin } from './sakurafrp.js'
import { preferredLanAddress } from './tunnel.js'
import { buildChannels, isAllowedChannel } from './channels.js'
import { repairCloudflaredConnection } from './connection-repair.js'
import { friendlyError } from './errcode.js'
import { detectInboundBlockers, removeInboundBlockers } from './firewall-guard.js'
import { parseCookies, readBody, readJsonBody, safeJsonParse } from './http-utils.js'
import { adminPage } from './personal-agent/admin-page.js'
import { PACKAGE_RE } from './personal-agent/event-envelope.js'

const BASE = '/plugins/dsh-mobile-bridge'
const DEVICE_COOKIE = 'dmb'

// PWA 安装期静态资源（manifest / 图标）：未配对也必须可读，见 routeAuth
const PWA_STATIC_RE = /^\/(manifest\.webmanifest|apple-touch-icon\.png|icon-(192|512)\.png|sw\.js)$/

// readBody / readJsonBody / parseCookies 已收敛到 lib/http-utils.js（P0-2/P1-1 单一实现）

const isLoopback = (address) => {
  const text = String(address ?? '')
  return text === '127.0.0.1' || text === '::1' || text === '::ffff:127.0.0.1'
}

/**
 * 宿主路由准入声明（需 dsh >= 0.2.3，见 package.json engines.dsh）。
 *
 * 宿主 webserver 对未声明 auth 的路由按 "required" 处理，会走 webserver/authorize
 * 门要一个 owner Peer；本插件此前没声明过，于是手机直连 8788 拿不到任何响应，
 * 只能靠 edge 反代 + 自动登录顶过去 —— 这就是市场条目里那句披露的由来。
 *
 * 这里把「哪些路径允许未认证到达」显式交给宿主，判定必须与 edge.js 的
 * requestHandler 逐条对齐，否则等于把 edge 的门禁绕过去另开一道：
 * - /pair*：配对入口，未绑定设备必须可达（edge.js 同样豁免，另有 pairLimiter 限速）
 * - PWA 静态资源：安装清单与图标，浏览器在安装前就要读
 * - 其余：'required' —— 手机带 dmb cookie 时由 owner Peer 门放行，桌面本机由
 *   宿主自身的 cookie 认证放行；handler 内的 requireLoopback / deviceOf 继续
 *   做细粒度判定（宿主只回答「这是不是这台机器的 owner」，不区分手机与桌面）。
 */
const routeAuth = (request) => {
  const pathname = request?.url?.pathname ?? ''
  if (!pathname.startsWith(BASE)) return 'required'
  if (pathname === `${BASE}/pair` || pathname.startsWith(`${BASE}/pair/`)) return 'anonymous'
  if (PWA_STATIC_RE.test(pathname.slice(BASE.length))) return 'anonymous'
  return 'required'
}

const json = (res, status, value) => {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * C-13：错误响应统一出口——带 errcode 的都补 `friendly: { zh, en }`（errcode.js 集中登记）。
 * extra 允许附加字段（如 needsAdmin、hint）。
 */
const jsonError = (res, status, code, extra = {}) => {
  const friendly = friendlyError(code)
  json(res, status, { ok: false, error: code, ...(friendly === undefined ? {} : { friendly }), ...extra })
}

const bytes = (res, status, buffer, contentType, cacheControl) => {
  res.writeHead(status, {
    'content-type': contentType,
    'cache-control': cacheControl,
    'content-length': buffer.length,
  })
  res.end(buffer)
}

const html = (res, status, body) => {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

const escapeHtml = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))

const qrDataUrl = async (text) => {
  try {
    const module = await import('qrcode')
    const QRCode = module.default ?? module
    return await QRCode.toDataURL(text, { margin: 1, width: 320, errorCorrectionLevel: 'M' })
  } catch {
    return undefined
  }
}

/** R3 DMB-003/014：配对页文案唯一来源 = locale/{zh,en}.json（与 package.json exports 对齐）。
 *  同步读取一次并缓存；文件缺失时回退到内置最小中文文案（保证页面永远可渲染）。 */
const LOCALE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../locale')
const loadLocale = (name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(LOCALE_DIR, `${name}.json`), 'utf8'))
  } catch {
    return undefined
  }
}
const LOCALE = { zh: loadLocale('zh') ?? {}, en: loadLocale('en') ?? {} }

/** R3 DMB-003：按 Accept-Language 协商配对页语言（zh 默认，en 次之）。 */
const pickLocale = (req) => {
  const header = String(req?.headers?.['accept-language'] ?? '')
  const langs = header.split(',').map((part) => part.trim().toLowerCase())
  for (const tag of langs) {
    const base = tag.split(';')[0]
    if (base.startsWith('zh')) return 'zh'
    if (base.startsWith('en')) return 'en'
  }
  return 'zh'
}

/** 只对真公网地址做健康探测；loopback/LAN 直连不发起无意义的外网请求。 */
const probeIfPublic = async (url) => {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|192\.168\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(url)) return false
  return probePublic(url)
}

/** 绑定失败 reason → locale 文案（不再暴露内部记号）。 */
const pairErrorText = (locale, reason) => {
  const t = (LOCALE[locale] ?? LOCALE.zh).pair ?? {}
  if (reason === 'wrong-password') return t.wrongPassword ?? (locale === 'en' ? 'Incorrect binding password' : '绑定密码不正确')
  if (reason === 'too-many-attempts') return t.tooMany ?? (locale === 'en' ? 'Too many attempts, please try again later' : '尝试过于频繁，请稍后再试')
  return `${locale === 'en' ? 'Binding failed' : '绑定失败'}（${reason}）`
}

/** 剩余尝试次数提示（接近限速时亮出，带单复数）。 */
const pairRemainText = (locale, remaining) => {
  const t = (LOCALE[locale] ?? LOCALE.zh).pair ?? {}
  if (typeof t.remain === 'string') return t.remain.replace('{n}', String(remaining))
  return locale === 'en'
    ? `${remaining} attempt${remaining === 1 ? '' : 's'} left before a 1-minute cooldown`
    : `还可再试 ${remaining} 次，之后将限速 1 分钟`
}

/** 绑定页：显示地址二维码（默认折叠，点按展开）+ 密码输入框。
 *  二维码只编码纯 URL，不含任何密码/自动提交脚本。
 *  values 用于失败后回填设备名（密码不回填——避免绑定密码落入 HTML 源码，
 *  改为 autofocus 让用户直接重输）。 */
function pairPage({ publicBase, error, notice, values = {}, locale = 'zh', code = '' }) {
  const t = (LOCALE[locale] ?? LOCALE.zh).pair ?? {}
  const fallback = (value, en, zh) => value ?? (locale === 'en' ? en : zh)
  const target = `${publicBase}/plugins/dsh-mobile-bridge/pair`
  const lang = locale === 'en' ? 'en' : 'zh-CN'
  const name = typeof values.name === 'string' ? values.name : ''
  const showPw = fallback(t.showPw, 'Show', '显示')
  const hidePw = fallback(t.hidePw, 'Hide', '隐藏')
  // 扫码带来的 6 位一次性码：有码时首屏只给「一键绑定」，密码表单收进折叠兜底区。
  const linkCode = /^\d{6}$/.test(String(code).trim()) ? String(code).trim() : ''
  const oneTap = fallback(t.oneTap, 'Bind in one tap', '一键绑定')
  const oneTapHint = fallback(t.oneTapHint, 'This QR carries a one-time code — tap below to bind.', '二维码已带一次性连接码，点下面的按钮即可完成绑定。')
  const manualFallback = fallback(t.manualFallback, 'Use binding password instead (fallback)', '改用绑定密码（备用方式）')
  const manualHint = fallback(t.manualHint, 'If scanning failed, enter the password shown on your computer.', '扫码失败时，可输入电脑上显示的绑定密码完成绑定。')
  const passwordForm = `<form method="post" action="${BASE}/pair">
  <div class="pwrow">
    <input id="pw" name="password" type="password" autocomplete="current-password" placeholder="${escapeHtml(fallback(t.password, 'Binding password', '绑定密码'))}" maxlength="64"${linkCode ? '' : ' autofocus'}>
    <button type="button" class="eye" data-toggle-pw aria-label="${escapeHtml(showPw)}">${escapeHtml(showPw)}</button>
  </div>
  <input name="name" value="${escapeHtml(name)}" placeholder="${escapeHtml(fallback(t.name, 'Device name (optional)', '设备名（可选）'))}" maxlength="48" style="font-size:14px">
  <button type="submit">${escapeHtml(fallback(t.submit, 'Bind', '绑定'))}</button>
</form>`
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(fallback(t.title, 'Bind phone', '绑定手机'))}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
  font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;
  background:#0f172a;color:#e2e8f0;padding:24px;padding-bottom:calc(24px + env(safe-area-inset-bottom))}
.card{width:100%;max-width:360px;background:#111c33;border:1px solid #24324f;border-radius:18px;padding:22px;box-shadow:0 20px 60px rgba(0,0,0,.45)}
h1{margin:0 0 4px;font-size:18px}
p{margin:0 0 16px;color:#94a3b8;font-size:13px}
.addr{word-break:break-all;font:12px/1.5 ui-monospace,Consolas,monospace;color:#93c5fd;background:#0b1424;padding:8px 10px;border-radius:10px}
input{width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #33415c;background:#0b1424;color:#e2e8f0;font-size:17px;text-align:center;margin:10px 0}
button{width:100%;padding:13px;border:0;border-radius:10px;background:#2563eb;color:#fff;font-size:15px;font-weight:600}
.err{background:#7f1d1d;color:#fecaca;border-radius:10px;padding:10px;font-size:13px;margin-bottom:12px}
.notice{color:#fbbf24;font-size:12px;margin:-8px 0 12px}
.pwrow{position:relative}
.pwrow input{padding-right:64px}
.eye{position:absolute;top:1px;right:1px;bottom:1px;width:auto;padding:0 12px;background:transparent;color:#93c5fd;font-size:13px;font-weight:500}
details.qrbox{margin:0 0 14px}
details.qrbox summary{cursor:pointer;color:#93c5fd;font-size:13px;list-style:none;padding:6px 0}
details.qrbox summary::-webkit-details-marker{display:none}
details.qrbox img.qr{margin-top:10px}
details.manualbox{margin:16px 0 0;border-top:1px solid #24324f;padding-top:12px}
details.manualbox summary{cursor:pointer;color:#93c5fd;font-size:13px;list-style:none;padding:6px 0}
details.manualbox summary::-webkit-details-marker{display:none}
button.onetap{background:#16a34a}
img.qr{display:block;width:100%;max-width:260px;margin:0 auto;border-radius:12px;background:#fff;padding:8px;box-sizing:border-box}
</style></head>
<body><div class="card">
<h1>${escapeHtml(fallback(t.h1, 'Bind phone', '绑定手机'))}</h1>
<p>${escapeHtml(fallback(t.hint, 'Enter the binding password shown on your computer.', '输入电脑上显示的绑定密码完成绑定。'))}</p>
${error ? `<div class="err">${escapeHtml(error)}</div>` : ''}
${notice ? `<p class="notice">${escapeHtml(notice)}</p>` : ''}
<div id="qr-slot"></div>
<div class="addr">${escapeHtml(target.replace(/\/pair$/, '/'))}</div>
${linkCode
  ? `<p>${escapeHtml(oneTapHint)}</p>
<form method="post" action="${BASE}/pair">
  <input type="hidden" name="code" value="${escapeHtml(linkCode)}">
  <input name="name" value="${escapeHtml(name)}" placeholder="${escapeHtml(fallback(t.name, 'Device name (optional)', '设备名（可选）'))}" maxlength="48" style="font-size:14px">
  <button type="submit" class="onetap">${escapeHtml(oneTap)}</button>
</form>
<details class="manualbox"><summary>${escapeHtml(manualFallback)}</summary>
<p>${escapeHtml(manualHint)}</p>
${passwordForm}
</details>`
  : passwordForm}
<script>
(function () {
  var showText = ${JSON.stringify(showPw)}, hideText = ${JSON.stringify(hidePw)}
  document.addEventListener('click', function (event) {
    var el = event.target.closest('[data-toggle-pw]')
    if (el === null) return
    var input = document.getElementById('pw')
    if (input === null) return
    var hidden = input.type === 'password'
    input.type = hidden ? 'text' : 'password'
    el.textContent = hidden ? hideText : showText
    el.setAttribute('aria-label', el.textContent)
  })
})()
</script>
</div></body></html>`
}

/**
 * 绑定失败限速：按来源 IP 的滑动窗口（默认每分钟 10 次）。
 * now 可注入，便于测试推进虚拟时钟；key 复用 pollKeyOf(req)。
 * C-8：ua: 前缀的桶（frpc 回源、只有 UA 维度）放宽到 relaxedPerMinute（默认 30），
 * 防止一台设备的错误密码把同一隧道里的其他设备连坐。
 * 主返回保持 boolean（既有调用方/测试依赖）；同时把窗口内剩余可尝试次数
 * 记录在 fn.remaining(key) 上，供绑定页提示「还剩 N 次机会」。
 */
export function createPairAttemptLimiter({ perMinute = 10, relaxedPerMinute = 30, now = Date.now } = {}) {
  const hits = new Map()
  const limitOf = (key) => (typeof key === 'string' && key.startsWith('ua:') ? relaxedPerMinute : perMinute)
  const remainingOf = (key) => {
    const record = hits.get(key)
    if (record === undefined) return limitOf(key)
    if (now() - record.windowStart > 60_000) return limitOf(key)
    return Math.max(0, limitOf(key) - record.count)
  }
  const attempt = (key) => {
    const nowMs = now()
    const record = hits.get(key) ?? { windowStart: nowMs, count: 0 }
    if (nowMs - record.windowStart > 60_000) {
      record.windowStart = nowMs
      record.count = 0
    }
    record.count += 1
    hits.set(key, record)
    if (hits.size > 2000) {
      for (const [k, v] of hits) {
        if (nowMs - v.windowStart > 120_000) hits.delete(k)
      }
    }
    return record.count <= limitOf(key)
  }
  attempt.remaining = remainingOf
  return attempt
}

/**
 * 轮询限速键：隧道流量回源是 loopback，优先取真实访客 IP（与 edge 的 limiterKeyOf 同思路）。
 * C-8：frpc（SakuraFrp）回源只有 loopback 记录、没有 cf-connecting-ip，
 * 若沿用共享桶，一台手机的错误密码会把经同一隧道的全部设备连坐限速。
 * 此时退化为 UA 分桶（阈值放宽见 createPairAttemptLimiter.relaxedPerMinute）。
 */
export const pollKeyOf = (req) => {
  const forwarded = String(req.headers['x-dmb-forwarded-for'] ?? '')
  if (forwarded === '127.0.0.1' || forwarded === '::1' || forwarded === '::ffff:127.0.0.1') {
    const cf = req.headers['cf-connecting-ip']
    if (typeof cf === 'string' && cf.trim() !== '') return `cf:${cf.trim()}`
    const ua = String(req.headers['user-agent'] ?? '').trim().slice(0, 64)
    return `ua:${ua}`
  }
  return forwarded || req.socket.remoteAddress || 'unknown'
}

export function registerRoutes(ctx, deps) {
  const { config, pairing, hub, bridge, always, store, log, getPublicBase, getEdgeStatus, tunnel, hostLogin, setPublicBase, rebuildTunnel, binding, quickLink, controlPlane, agentRouter } = deps

  const deviceOf = (req) => {
    const cookies = parseCookies(req.headers.cookie)
    return pairing.authenticate(cookies[DEVICE_COOKIE])
  }

  // 密码是长期有效的，必须挡暴力破解：按来源 IP 的失败次数滑动窗口（每 10 次/分钟）。
  const pairLimiter = deps.pairLimiter ?? createPairAttemptLimiter()

  // 目录选择器是桌面屏幕上的模态交互：同一时刻只允许一个请求把它打开，
  // 否则手机上连点两下会弹出两个系统对话框，用户根本分不清该选哪一个。
  let pickingDirectory = false

  // 手机顶栏刷新触发的自愈：同一时刻只允许一次，避免连点同时改服务/重启。
  let repairingConnection = false
  let lastRepairAt = 0

  /**
   * 「真的来自本机」判定。
   *
   * 不能只看 socket 地址：edge 反代回源时源地址就是 127.0.0.1，若不区分，
   * 任何经 edge 进来的手机都会被当成桌面本机，从而拿到绑定密码、设备列表、
   * 甚至撤销全部设备。edge 会给每个转发请求打上 `x-dmb-forwarded-for`，
   * 这里以「没有该头」作为本机的必要条件。
   */
  const requireLoopback = (req) => {
    if (req.headers['x-dmb-forwarded-for'] !== undefined) return false
    return isLoopback(req.socket.remoteAddress)
  }

  /**
   * 「本机验收探针可用」判定，比 requireLoopback 略宽：PC 侧验收脚本经 edge 访问时，
   * edge 无条件打 `x-dmb-forwarded-for`，严格版会把自己误判成外部设备。
   * 探针路由不吐任何凭据；settle 走 bridge.decideProbe、purge 前置 bridge.isProbe 门禁，
   * 只能操作探针自己创建的审批，绝不触碰真实待审批。剩余风险只在「经隧道且无公共痕迹头
   * 的 TCP 转发被误当本机」（公共通道痕迹头 cf-connecting-ip / x-real-ip 在此拦截，
   * 且隧道仅在公网灾备激活时启用），后果限于制造/清撤探针噪音。
   */
  const requireLocalProbe = (req) => {
    if (req.headers['x-dmb-forwarded-for'] === undefined) return isLoopback(req.socket.remoteAddress)
    const ff = String(req.headers['x-dmb-forwarded-for'] ?? '').split(',')[0].trim()
    if (!isLoopback(ff)) return false
    if (req.headers['cf-connecting-ip'] !== undefined) return false
    if (req.headers['x-real-ip'] !== undefined) return false
    return true
  }

  // 配对交付时要新鲜的宿主 owner cookies（宿主重启后旧的全失效）
  const dshCoveredUrl = async () => {
    if (hostLogin === undefined) return undefined
    return hostLogin.login(true)
  }

  const tunnelSummary = () => {
    const state = tunnel?.status?.()
    if (state === undefined) return undefined
    return { enabled: state.enabled, mode: state.mode, running: state.running, url: state.url, lastError: state.lastError }
  }

  /**
   * Cookie 是否该打 Secure。
   *
   * 不能只看 publicBase：真机实测（adb reverse / 局域网 HTTP）下 publicBase 是 https 隧道地址，
   * 但手机实际是用 http 访问 edge 的，带 Secure 的 cookie 会被浏览器直接丢弃，
   * 表现为「配对成功但立刻掉回 authentication required」。
   * 以手机→edge 的真实协议为准；没有该头（本机 loopback 直连）时退回 publicBase 判定。
   */
  const shouldSecureCookie = async (req) => {
    const proto = req.headers['x-dmb-proto']
    if (typeof proto === 'string' && proto.trim() !== '') return proto.trim().toLowerCase() === 'https'
    return (await getPublicBase()).startsWith('https:')
  }

  const handler = async (req, res) => {
    let pathname = '/'
    let search = new URLSearchParams()
    try {
      const url = new URL(req.url ?? '/', 'http://placeholder')
      pathname = url.pathname
      search = url.searchParams
    } catch {
      pathname = '/'
    }
    const route = pathname.slice(BASE.length) || '/'
    const method = (req.method ?? 'GET').toUpperCase()

    // ---- 绑定页（未绑定可达，靠绑定密码 + 限速保护） ----
    if (route === '/pair' && method === 'GET') {
      const publicBase = await getPublicBase()
      const qr = await qrDataUrl(`${publicBase}${BASE}/pair`)
      const locale = pickLocale(req)
      const rawCode = String(search.get('code') ?? '').trim()
      const code = /^\d{6}$/.test(rawCode) ? rawCode : ''
      const page = pairPage({
        publicBase,
        error: search.get('error') ?? undefined,
        locale,
        code,
      })
      const alt = (LOCALE[locale] ?? LOCALE.zh).pair?.qrAlt ?? (locale === 'en' ? 'Binding address QR code' : '绑定地址二维码')
      const qrToggle = (LOCALE[locale] ?? LOCALE.zh).pair?.qrToggle ?? (locale === 'en' ? 'Show QR code' : '点按显示二维码')
      // 二维码折叠在 <details> 里（窄屏不再喧宾夺主，点一下才展开）。
      const qrBlock = qr === undefined
        ? ''
        : `<details class="qrbox"><summary>${escapeHtml(qrToggle)}</summary>` +
          `<img class="qr" alt="${escapeHtml(alt)}" src="${qr}"></details>`
      const withQr = qr === undefined ? page : page.replace('<div id="qr-slot"></div>', qrBlock)
      html(res, 200, withQr)
      return
    }

    // ---- 绑定提交：密码正确即直接发设备令牌（无桌面确认、无扫码自动提交） ----
    if (route === '/pair' && method === 'POST') {
      const locale = pickLocale(req)
      const body = await readBody(req)
      let payload = {}
      try {
        payload = JSON.parse(body)
      } catch {
        for (const [key, value] of new URLSearchParams(body)) payload[key] = value
      }
      // 失败后保留用户已输入的设备名与一次性码（密码不回填，防泄漏进 HTML 源码）。
      const rawCode = typeof payload.code === 'string' ? payload.code.trim() : ''
      const keep = {
        name: typeof payload.name === 'string' ? payload.name.slice(0, 48) : '',
        code: /^\d{6}$/.test(rawCode) ? rawCode : '',
      }
      const renderError = async (status, error, notice) => html(res, status, pairPage({
        publicBase: await getPublicBase(),
        error,
        notice,
        values: keep,
        code: keep.code,
        locale,
      }))
      const limiterKey = pollKeyOf(req)
      if (!pairLimiter(limiterKey)) {
        await renderError(429, pairErrorText(locale, 'too-many-attempts'))
        return
      }
      if (binding === undefined) {
        jsonError(res, 503, 'binding-unavailable')
        return
      }
      // 剩余次数提示：4 次失败之后在页面上亮出来，避免用户被限速时一头雾水。
      const remaining = typeof pairLimiter.remaining === 'function' ? pairLimiter.remaining(limiterKey) : undefined
      const notice = typeof remaining === 'number' && remaining > 0 && remaining <= 4
        ? pairRemainText(locale, remaining)
        : undefined
      // C-10：先查设备配额再消费一次性码——配额满时码必须保持未消费，
      // 用户腾出槽位后（或换台设备）仍可用同一码完成绑定，而不是白白烧掉。
      const isApp = /dsh-mobile-bridge-android/i.test(String(req.headers['user-agent'] ?? ''))
      const linkCode = typeof payload.code === 'string' ? payload.code.trim() : ''
      if (typeof pairing.canIssueDevice === 'function' && pairing.canIssueDevice(req.headers['user-agent']) !== true) {
        const t = (LOCALE[locale] ?? LOCALE.zh).pair ?? {}
        const max = isApp ? (config.maxAppDevices ?? 1) : (config.maxWebDevices ?? 3)
        if (linkCode !== '') {
          await renderError(
            429,
            locale === 'en'
              ? 'This QR code is no longer valid. Please regenerate it on the desktop after freeing a device slot.'
              : '二维码已失效，请回电脑重新生成。可先在桌面端撤销一台旧设备后再生成。',
          )
        } else {
          const limitText = (t.limit ?? (locale === 'en' ? 'Device limit ({max}) reached' : '已达到设备上限（{max}），请先在桌面端撤销旧设备。')).replace('{max}', String(max))
          await renderError(429, limitText)
        }
        return
      }
      // 两条入口：一次性连接码（扫码/deep-link）或长期绑定密码。二者任一通过即发设备令牌。
      // 连接码在 verify 时即被消费（单次），因此即使后续发令牌失败也不会被重放。
      const byLink = linkCode !== '' && quickLink !== undefined && quickLink.verify(linkCode) === true
      if (!byLink && binding.verify(payload.password) !== true) {
        await renderError(403, pairErrorText(locale, 'wrong-password'), notice)
        return
      }
      const device = pairing.issueDevice(payload.name, req.headers['user-agent'])
      if (device === undefined) {
        const t = (LOCALE[locale] ?? LOCALE.zh).pair ?? {}
        const max = isApp ? (config.maxAppDevices ?? 1) : (config.maxWebDevices ?? 3)
        const limitText = (t.limit ?? (locale === 'en' ? 'Device limit ({max}) reached' : '已达到设备上限（{max}），请先在桌面端撤销旧设备。')).replace('{max}', String(max))
        await renderError(429, limitText)
        return
      }
      // APP 单槽位自动替换：旧 APP 的连接流和控制 WebSocket 都必须即时踢掉，
      // 否则旧令牌虽已撤销，仍占着在线审批名额且能继续下发指令。
      for (const oldId of device.replaced ?? []) {
        try { hub.disconnectDevice(oldId) } catch { /* ignore */ }
        try { controlPlane?.disconnectDevice?.(oldId) } catch { /* ignore */ }
      }
      const cookies = await dshCoveredUrl()
      const secure = await shouldSecureCookie(req)
      const setCookies = [
        `${DEVICE_COOKIE}=${device.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure ? '; Secure' : ''}`,
        ...(cookies ?? []),
      ]
      res.writeHead(303, { location: '/', 'set-cookie': setCookies })
      res.end()
      return
    }

    // ---- 扫码一键配对：生成一次性连接码 + deep-link 二维码（仅桌面 loopback 可读） ----
    // 手机不经过此接口：桌面点「扫码连接」，把二维码给手机扫，扫码后走 /pair 的 code 分支。
    if (route === '/quick-link' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      if (quickLink === undefined) {
        json(res, 503, { ok: false, error: 'quick-link-unavailable' })
        return
      }
      const publicBase = await getPublicBase()
      const issued = quickLink.issue()
      const deepLink = `dshmobile://pair/?base=${encodeURIComponent(publicBase)}&code=${encodeURIComponent(issued.code)}`
      // 单个二维码同时服务两端：APP 扫码识别 URL 里的 base+code 自动配对；
      // 手机浏览器扫码打开同一个 /pair 页，页面识别 code 后直接给「一键绑定」按钮。
      const webUrl = `${publicBase}${BASE}/pair?base=${encodeURIComponent(publicBase)}&code=${encodeURIComponent(issued.code)}`
      const qr = await qrDataUrl(webUrl)
      json(res, 200, {
        ok: true,
        code: issued.code,
        expiresAt: issued.expiresAt,
        ttlMs: issued.ttlMs,
        publicBase,
        deepLink,
        webUrl,
        qrDataUrl: qr,
      })
      return
    }

    // ---- 绑定信息（仅桌面 loopback 可读；密码不下发给手机） ----
    if (route === '/pairing.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      if (binding === undefined) {
        jsonError(res, 503, 'binding-unavailable')
        return
      }
      const publicBase = await getPublicBase()
      const qr = await qrDataUrl(`${publicBase}${BASE}/pair`)
      const info = binding.describe()
      json(res, 200, {
        ok: true,
        publicBase,
        pairUrl: `${publicBase}${BASE}/pair`,
        password: binding.reveal(),
        hasCustomBinding: info.hasCustom,
        createdAt: info.createdAt,
        qrDataUrl: qr,
      })
      return
    }

    // ---- 绑定密码重生成 / 自定义（仅桌面 loopback 可达） ----
    if (route === '/binding/regenerate' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      if (binding === undefined) {
        jsonError(res, 503, 'binding-unavailable')
        return
      }
      const payload = await readJsonBody(req)
      const raw = typeof payload.password === 'string' ? payload.password.trim() : ''
      // C-12b：revokeAll=true 时一并撤销全部设备令牌（默认 false，行为不变）。
      const revokeAll = payload.revokeAll === true
      let password
      try {
        password = binding.regenerate(raw === '' ? undefined : raw)
      } catch (error) {
        if (error instanceof Error && error.message === 'binding-password-length') {
          jsonError(res, 400, 'binding-password-length')
        } else {
          json(res, 500, { ok: false, error: 'binding-password-failed' })
        }
        return
      }
      let devicesRevoked = 0
      let closed = 0
      if (revokeAll) {
        devicesRevoked = pairing.revokeAll()
        closed = hub.disconnectAll()
      }
      const info = binding.describe()
      // C-12a：文案明示已配对设备是否受影响——换密码本身不动设备令牌（用户最关心的
      // 误解点）；revokeAll 组合动作则明示旧设备需要重新配对。
      json(res, 200, {
        ok: true,
        password,
        hasCustomBinding: info.hasCustom,
        createdAt: info.createdAt,
        devicesRevoked,
        closed,
        note: revokeAll
          ? {
              zh: `已更换绑定密码，并撤销全部已配对设备（${devicesRevoked} 台），旧设备需重新配对。`,
              en: `Binding password changed and all paired devices revoked (${devicesRevoked}). Devices must pair again.`,
            }
          : {
              zh: '已配对设备不受影响，现有设备令牌仍可正常连接。',
              en: 'Paired devices are unaffected; existing device tokens keep working.',
            },
      })
      return
    }

    // ---- 浏览器半身加载回执（自证客户端已注册） ----
    if (route === '/client-hello' && method === 'POST') {
      const payload = safeJsonParse(await readBody(req, 4096))
      const hello = deps.clientHello
      hello.count += 1
      hello.lastAt = Date.now()
      hello.note = typeof payload.note === 'string' ? payload.note.slice(0, 160) : hello.note
      hello.href = typeof payload.href === 'string' ? payload.href : hello.href
      json(res, 200, { ok: true })
      return
    }

    // ---- phone_control 工具（供 DSH Agent 调用；仅桌面 loopback 可达） ----
    // 宿主没有公开的工具注册 API，这里通过 HTTP 暴露最小可调用形态：
    //   GET  /phone-control/tool  → 工具 schema（Agent 可据此生成调用）
    //   POST /phone-control/invoke → 执行控制指令（高危 action 直接拒绝）
    // 人工审批由 phoneControlTool.invoke() 内部强制发起并等待 allowed-once。
    if (route === '/phone-control/tool' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const tool = deps.phoneControlTool
      if (tool === undefined) {
        json(res, 503, { ok: false, error: 'phone-control-unavailable' })
        return
      }
      json(res, 200, { ok: true, name: tool.name, description: tool.description, inputSchema: tool.schema })
      return
    }
    if (route === '/phone-control/invoke' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const tool = deps.phoneControlTool
      if (tool === undefined) {
        json(res, 503, { ok: false, error: 'phone-control-unavailable' })
        return
      }
      const input = await readJsonBody(req, 64 * 1024)
      // 调试/真机验收入口：允许调用方带上 sessionId，使 HTTP 调用与宿主工具调用
      // 拥有同一份会话上下文（通知点击回跳、审批归属都依赖它）。仅 loopback 可达，
      // 且 sessionId 不进入工具参数，避免污染 action 的 payload schema。
      const sessionId = typeof input?.sessionId === 'string' ? input.sessionId.trim() : ''
      const args = typeof input === 'object' && input !== null ? { ...input } : {}
      delete args.sessionId
      const result = await tool.invoke(args, sessionId === '' ? undefined : { sessionId, agent: { id: sessionId } })
      json(res, 200, { ok: result.status !== 'error', ...result })
      return
    }

    // ---- 欢迎卡（要 Star）的展示节奏：首次 → 第 3 天补一次 → 永久停 ----
    // 落盘在 <storeDir>/onboarding.json，与宿主端口无关（端口变化会清 localStorage）。
    if (route === '/star-card' && method === 'GET') {
      if (!requireLoopback(req) && deviceOf(req) === undefined) {
        json(res, 403, { ok: false, error: 'loopback-or-pair-required' })
        return
      }
      const cadence = deps.starCadence
      const view = typeof cadence?.snapshot === 'function' ? cadence.snapshot() : null
      json(res, 200, { ok: true, show: typeof cadence?.shouldShow === 'function' ? cadence.shouldShow() === true : false, state: view })
      return
    }
    if (route === '/star-card' && method === 'POST') {
      if (!requireLoopback(req) && deviceOf(req) === undefined) {
        json(res, 403, { ok: false, error: 'loopback-or-pair-required' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const cadence = deps.starCadence
      if (cadence === undefined || cadence === null) {
        json(res, 503, { ok: false, error: 'star-card-unavailable' })
        return
      }
      const event = typeof body?.event === 'string' ? body.event : ''
      if (event === 'shown') cadence.markShown()
      else if (event === 'starred') cadence.markStarred()
      else if (event === 'dismissed') cadence.markDismissed()
      else {
        json(res, 400, { ok: false, error: 'unknown-event' })
        return
      }
      json(res, 200, { ok: true, show: cadence.shouldShow() === true, state: cadence.snapshot() })
      return
    }

    // ---- 本次操作在手机上执行：模式切换（桌面 loopback 或已配对设备均可切换） ----
    // 会话级：必须带 sessionId。改 systemPrompt 引导，同时通过 setPhoneMode 立即重算
    // 该会话的工具门：开启时只保留手机工具，关闭时把手机工具藏起来并恢复电脑工具。
    // 缺 sessionId 直接 400 —— 退回全局开关会重新引入「一个会话影响全部会话」的老问题。
    if (route === '/phone-control/mode' && method === 'GET') {
      if (!requireLoopback(req) && deviceOf(req) === undefined) {
        json(res, 403, { ok: false, error: 'loopback-or-pair-required' })
        return
      }
      const sessionId = search.get('sessionId') ?? ''
      if (typeof sessionId !== 'string' || sessionId === '') {
        json(res, 400, { ok: false, error: 'session-required' })
        return
      }
      const enabled = typeof deps.isPhoneModeOn === 'function'
        ? deps.isPhoneModeOn(sessionId) === true
        : deps.phoneMode?.enabled === true
      json(res, 200, { ok: true, sessionId, enabled })
      return
    }
    if (route === '/phone-control/mode' && method === 'POST') {
      if (!requireLoopback(req) && deviceOf(req) === undefined) {
        json(res, 403, { ok: false, error: 'loopback-or-pair-required' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
      if (sessionId === '') {
        json(res, 400, { ok: false, error: 'session-required' })
        return
      }
      if (typeof deps.setPhoneMode === 'function') {
        deps.setPhoneMode(sessionId, body?.enabled === true)
      } else if (deps.phoneMode !== undefined && deps.phoneMode !== null) {
        deps.phoneMode.enabled = body?.enabled === true
      }
      const enabled = typeof deps.isPhoneModeOn === 'function'
        ? deps.isPhoneModeOn(sessionId) === true
        : deps.phoneMode?.enabled === true
      // 同一会话可能同时开在桌面页和手机上，两边各持一份开关状态。
      // 谁改的就广播给所有连接（含自己，幂等），另一端据此同步，避免
      // 「PC 上开了、手机上还显示关」这种双端不一致。
      try {
        deps.hub?.broadcast?.({ type: 'phone-mode', sessionId, enabled })
      } catch {
        /* 推送失败不影响本次写入结果 */
      }
      json(res, 200, { ok: true, sessionId, enabled })
      return
    }

    // ---- 手机能力画像只读副本（loopback only，供 UI/调试） ----
    if (route === '/phone-profile.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const store = deps.phoneProfile
      const view = store?.get?.() ?? { available: false, profile: null, updatedAt: null }
      json(res, 200, { ok: true, ...view, summary: store?.describe?.() ?? '' })
      return
    }

    // ---- AppMemory 配方管理（loopback only，本机 PC；只存本机，不随配对下发） ----
    if (route === '/app-memory.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const mem = deps.appMemory
      if (!mem) {
        json(res, 200, { ok: true, available: false, recipes: [], dir: null })
        return
      }
      json(res, 200, { ok: true, available: true, dir: mem.dir, recipes: await mem.listAll() })
      return
    }
    if (route === '/app-memory/export' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const mem = deps.appMemory
      json(res, 200, mem ? await mem.export() : { exportedAt: Date.now(), recipes: [] })
      return
    }
    if (route === '/app-memory/remove' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const mem = deps.appMemory
      const body = await readJsonBody(req, 16 * 1024)
      if (!mem) {
        json(res, 200, { ok: true, removed: 0 })
        return
      }
      json(res, 200, { ok: true, ...(await mem.remove(body?.id)) })
      return
    }

    // ---- Skill 确定性重放（loopback only；run 不调用模型、不做路由） ----
    if (route === '/skills.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const store = deps.skillStore
      json(res, 200, {
        ok: true,
        available: Boolean(store),
        dir: store?.filePath ?? null,
        skills: store ? await store.listAll() : [],
      })
      return
    }
    if (route === '/skills/export' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const store = deps.skillStore
      json(res, 200, store ? await store.export() : { exportedAt: Date.now(), skills: [] })
      return
    }
    if (route === '/skills/run' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const runner = deps.skillRunner
      if (!runner) {
        json(res, 200, { status: 'error', error: { code: 'skill-runner-unavailable', message: 'SkillRunner 不可用' } })
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      const result = await runner.run({
        skillId: body?.skillId,
        version: body?.version,
        contentHash: body?.contentHash ?? body?.context?.contentHash,
        variables: body?.variables ?? {},
        context: body?.context ?? {},
        sessionId: body?.sessionId ?? '',
        deviceId: body?.deviceId ?? null,
      })
      json(res, result.status === 'ok' ? 200 : 400, result)
      return
    }
    if (route === '/skills/migrate' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const store = deps.skillStore
      const mem = deps.appMemory
      if (!store || !mem) {
        json(res, 200, { ok: false, error: 'skill-store or app-memory unavailable' })
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      const recipe = (await mem.listAll()).find((item) => item && item.id === body?.recipeId)
      if (!recipe) {
        json(res, 200, { ok: false, error: 'recipe-not-found' })
        return
      }
      const { skillFromRecipe } = await import('./skill-migration.js')
      const migrated = skillFromRecipe(recipe, { description: body?.description, id: body?.skillId })
      if (!migrated.ok) {
        json(res, 200, migrated)
        return
      }
      json(res, 200, await store.save(migrated.skill))
      return
    }
    if (route === '/skills/promote' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const store = deps.skillStore
      if (!store) {
        json(res, 200, { ok: false, error: 'skill-store unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      json(res, 200, await store.setStatus(body?.id ?? body?.skillId, body?.status ?? 'verified'))
      return
    }

    // ---- Personal Agent 控制台（loopback only）：规则、决策留痕、正文白名单 ----
    if (route === '/personal-agent/state.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const store = deps.skillStore
      const { notificationContentPackages } = await import('./personal-agent/event-envelope.js')
      const state = agent?.state?.() ?? {}
      json(res, 200, {
        ok: true,
        available: Boolean(agent),
        rules: agent ? await agent.listRules() : [],
        decisions: state.recentDecisions ?? [],
        whitelist: notificationContentPackages(),
        screenState: state.screenState ?? 'unknown',
        deferredCount: state.deferredCount ?? 0,
        rulesPath: state.rulesPath ?? null,
        skills: store ? { available: true, count: (await store.listAll()).length } : { available: false, count: 0 },
      })
      return
    }
    if (route === '/personal-agent/rules' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      json(res, 200, await agent.upsertRule(body?.rule))
      return
    }
    if (route === '/personal-agent/rules.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      json(res, 200, { ok: true, rules: await agent.listRules() })
      return
    }
    if (route === '/personal-agent/rules/export.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, rules: agent?.exportRules?.() ?? [] })
      return
    }
    if (route === '/personal-agent/rules/import' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 512 * 1024)
      json(res, 200, await agent.importRules(body?.rules))
      return
    }
    if (route === '/personal-agent/rules/preview' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      json(res, 200, await agent.previewRule(body?.rule, body?.event))
      return
    }
    if (route === '/personal-agent/rules/validate' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 64 * 1024)
      const result = agent.validateRuleInput?.(body?.rule) ?? { ok: false, error: 'unavailable' }
      json(res, result.ok === true ? 200 : 400, result)
      return
    }
    if (route === '/personal-agent/rules/revisions' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const ruleId = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('ruleId')
      if (!ruleId) {
        jsonError(res, 400, 'rule-id-required')
        return
      }
      json(res, 200, { ok: true, revisions: deps.personalAgent?.listRuleRevisions?.(ruleId) ?? [] })
      return
    }
    if (route === '/personal-agent/rules/rollback' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      if (!body?.ruleId || !Number.isInteger(body?.version)) {
        jsonError(res, 400, 'invalid-rollback-input')
        return
      }
      const result = await deps.personalAgent?.rollbackRule?.(body.ruleId, body.version)
      json(res, result?.ok === false ? 404 : 200, result ?? { ok: false, error: 'personal-agent-unavailable' })
      return
    }
    if (route === '/personal-agent/rules/delete' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const removed = await agent.removeRule(body?.id)
      json(res, 200, { ok: removed > 0, removed })
      return
    }
    if (route === '/personal-agent/rules/toggle' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      json(res, 200, await agent.setRuleEnabled?.(body?.ruleId, body?.enabled === true))
      return
    }
    if (route === '/personal-agent/automation-grants.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.listAutomationGrants) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      json(res, 200, { ok: true, grants: agent.listAutomationGrants() })
      return
    }
    if (route === '/personal-agent/automation-grants/revoke' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.revokeAutomationGrant) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const revoked = agent.revokeAutomationGrant(body?.id)
      json(res, revoked ? 200 : 404, { ok: revoked, ...(revoked ? {} : { error: 'grant-not-found' }) })
      return
    }
    if (route === '/personal-agent/rule-revisions.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.listRuleRevisions) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const ruleId = search.get('ruleId')
      if (typeof ruleId !== 'string' || ruleId === '') {
        jsonError(res, 400, 'ruleId-required')
        return
      }
      json(res, 200, { ok: true, revisions: agent.listRuleRevisions(ruleId, { limit: 50 }) })
      return
    }
    if (route === '/personal-agent/rollback' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.rollbackRule) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      json(res, 200, await agent.rollbackRule(body?.ruleId, body?.version))
      return
    }
    if (route === '/personal-agent/memory.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const q = search.get('q')
      if (typeof q === 'string' && q !== '') {
        json(res, 200, { ok: true, memories: agent?.searchEpisodes?.(q, { limit: 20 }) ?? [] })
      } else {
        json(res, 200, { ok: true, memories: agent?.listMemories?.({ limit: 50 }) ?? [] })
      }
      return
    }
    if (route === '/personal-agent/memory/delete' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const body = await readJsonBody(req, 16 * 1024)
      const removed = agent?.deleteMemory?.(body?.key) === true
      json(res, 200, { ok: removed, removed })
      return
    }
    if (route === '/personal-agent/memory/episode' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const body = await readJsonBody(req, 16 * 1024)
      if (typeof body?.summary !== 'string' || body.summary.trim() === '') {
        jsonError(res, 400, 'summary-required')
        return
      }
      const result = agent?.addEpisode?.({
        summary: body.summary,
        detail: typeof body.detail === 'string' ? body.detail : null,
        source: typeof body.source === 'string' ? body.source : 'local-admin',
        ttlMs: Number.isFinite(body.ttlMs) && body.ttlMs > 0 ? body.ttlMs : null,
      }) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok === false ? 400 : 200, result)
      return
    }
    if (route === '/personal-agent/memory/episode/delete' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const body = await readJsonBody(req, 16 * 1024)
      const removed = typeof body?.id === 'string' && agent?.deleteEpisode?.(body.id) === true
      json(res, 200, { ok: removed, removed })
      return
    }
    if (route === '/personal-agent/feedback' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const body = await readJsonBody(req, 16 * 1024)
      const result = await agent?.feedback?.(body ?? {}) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (route === '/personal-agent/feedback/drafts.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const url = new URL(req.url, 'http://127.0.0.1')
      const status = url.searchParams.get('status') || 'pending'
      const limit = url.searchParams.get('limit')
      json(res, 200, { drafts: deps.personalAgent?.listFeedbackDrafts?.({ status, limit }) ?? [] })
      return
    }
    if (route === '/personal-agent/feedback/drafts/apply' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      if (typeof body?.id !== 'string' || body.id === '') {
        jsonError(res, 400, 'invalid-draft-id')
        return
      }
      const result = await deps.personalAgent?.applyFeedbackDraft?.(body.id) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok ? 200 : 404, result)
      return
    }
    if (route === '/personal-agent/memory' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const body = await readJsonBody(req, 16 * 1024)
      const result = agent?.setMemory?.({
        key: body?.key,
        value: body?.value,
        sensitivity: body?.sensitivity,
        confidence: body?.confidence,
        expiresAt: body?.expiresAt,
        source: 'manual',
      }) ?? { ok: false, error: 'memory-unavailable' }
      json(res, result?.ok === true ? 200 : 400, result)
      return
    }
    if (route === '/personal-agent/jobs.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const status = search.get('status')
      const limit = Number(search.get('limit') ?? 50)
      json(res, 200, {
        ok: true,
        jobs: agent?.listJobs?.({ status: status === null || status === '' ? undefined : status, limit }) ?? [],
      })
      return
    }
    if (route === '/personal-agent/health.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, health: agent?.health?.() ?? null })
      return
    }
    if (route === '/personal-agent/config.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, config: deps.personalAgent?.config?.() ?? null })
      return
    }
    if (route === '/personal-agent/event-sources.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, sources: deps.personalAgent?.listEventSources?.() ?? [] })
      return
    }
    if (route === '/personal-agent/connectors.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, connectors: deps.personalAgent?.listConnectors?.() ?? [] })
      return
    }
    if (route === '/personal-agent/diagnostics.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, diagnostics: (await agent?.diagnostics?.()) ?? null })
      return
    }
    if (route.startsWith('/personal-agent/traces/') && route.endsWith('.json') && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const runId = decodeURIComponent(route.slice('/personal-agent/traces/'.length, -'.json'.length))
      const payload = deps.personalAgent?.exportTrace?.(runId) ?? null
      if (payload === null) {
        jsonError(res, 404, 'run-not-found')
        return
      }
      json(res, 200, payload)
      return
    }
    if (route === '/personal-agent/mcp.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, mcp: agent?.mcpStatus?.() ?? { servers: [], tools: [] } })
      return
    }
    if (route === '/personal-agent/costs.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, costs: deps.personalAgent?.costs?.() ?? null })
      return
    }
    if (route === '/personal-agent/jobs/cancel' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.cancelJob) {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      if (typeof body?.id !== 'string' && typeof body?.id !== 'number') {
        jsonError(res, 400, 'id-required')
        return
      }
      json(res, 200, agent.cancelJob(body.id))
      return
    }
    if (route === '/personal-agent/runs.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const limit = Number(search.get('limit') ?? 50)
      const status = search.get('status') || undefined
      const ruleId = search.get('ruleId') || undefined
      json(res, 200, { ok: true, runs: agent?.listRuns?.({ status, ruleId, limit }) ?? [] })
      return
    }
    const runDetailMatch = /^\/personal-agent\/runs\/([^/]+)\.json$/.exec(route)
    if (runDetailMatch !== null && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const runId = decodeURIComponent(runDetailMatch[1])
      const agent = deps.personalAgent
      const run = agent?.getRun?.(runId) ?? null
      if (run === null) {
        json(res, 404, { ok: false, error: 'run-not-found' })
        return
      }
      json(res, 200, { ok: true, run, steps: agent?.listRunSteps?.(runId) ?? [] })
      return
    }
    if (route === '/personal-agent/dead-letters.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const limit = Number(search.get('limit') ?? 50)
      json(res, 200, { ok: true, jobs: agent?.listJobs?.({ status: 'dead', limit }) ?? [] })
      return
    }
    if (route === '/personal-agent/dead-letters/replay' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const id = body?.id
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        json(res, 400, { ok: false, error: 'id-must-be-positive-integer' })
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, id, replayed: agent?.replayJob?.(id) === true })
      return
    }
    if (route === '/personal-agent/runs/retry' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const runId = body?.runId
      if (typeof runId !== 'string' || runId.trim() === '') {
        json(res, 400, { ok: false, error: 'runId-required' })
        return
      }
      const agent = deps.personalAgent
      const result = agent?.retryRun?.(runId.trim(), { force: body?.force === true }) ?? { ok: false, error: 'unavailable' }
      json(res, result.ok === true ? 200 : 404, result)
      return
    }
    if (route === '/personal-agent/runs/cancel' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const runId = body?.runId
      if (typeof runId !== 'string' || runId.trim() === '') {
        json(res, 400, { ok: false, error: 'runId-required' })
        return
      }
      const result = deps.personalAgent?.cancelRun?.(runId.trim()) ?? { ok: false, error: 'unavailable' }
      const status = result.ok === true ? 200 : result.error === 'run-not-found' ? 404 : 409
      json(res, status, result)
      return
    }
    // 管理台页面本身只读，所有写操作仍走各自的 JSON 端点。
    if (route === '/personal-agent/' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      html(res, 200, adminPage())
      return
    }
    if (route === '/personal-agent/kill-switch' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent || typeof agent.setKillSwitch !== 'function') {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      if (typeof body?.enabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'enabled-must-be-boolean' })
        return
      }
      json(res, 200, agent.setKillSwitch(body.enabled))
      return
    }
    if (route === '/personal-agent/webhook' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent || typeof agent.receiveWebhook !== 'function') {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      // 签名覆盖原始请求体，必须先拿到原文再解析。
      const raw = await readBody(req, 64 * 1024)
      const result = await agent.receiveWebhook(raw, req.headers)
      json(res, result.ok ? 200 : result.error === 'webhook-disabled' ? 404 : 401, result)
      return
    }
    if (route === '/personal-agent/notification-packages.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent || typeof agent.listContentPackages !== 'function') {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      json(res, 200, { ok: true, ...agent.listContentPackages() })
      return
    }
    if (route === '/personal-agent/notification-packages' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      if (!agent || typeof agent.applyContentPackages !== 'function') {
        json(res, 200, { ok: false, error: 'personal-agent-unavailable' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const action = body?.action
      const pkg = typeof body?.package === 'string' ? body.package.trim() : ''
      if (action !== 'add' && action !== 'remove') {
        json(res, 400, { ok: false, error: 'action-must-be-add-or-remove' })
        return
      }
      if (pkg === '' || pkg.length > 180 || !PACKAGE_RE.test(pkg)) {
        json(res, 400, { ok: false, error: 'invalid-package-name' })
        return
      }
      if (action === 'remove' && pkg === 'com.dsh.mobilebridge') {
        json(res, 400, { ok: false, error: 'protected-package' })
        return
      }
      const current = agent.listContentPackages().packages
      const next = action === 'add'
        ? [...new Set([...current, pkg])]
        : current.filter((item) => item !== pkg)
      // 授权卡走设备流：用户必须在手机上点允许；automation=true 保证超时/离线一律拒绝。
      let outcome
      try {
        outcome = await bridge?.requestDeviceApproval?.({
          toolName: 'notification_content_packages',
          callId: `npa-${Date.now().toString(36)}`,
          args: { action, package: pkg, next: next.sort() },
          reason: `申请${action === 'add' ? '加入' : '移出'}通知正文采集白名单：${pkg}`,
          displayReason: 'notification-content-packages',
          automation: true,
        })
      } catch (error) {
        outcome = 'unavailable'
        log(`notification-packages: approval failed: ${error?.message ?? error}`)
      }
      if (outcome !== 'allowed-once') {
        agent.appendAuditEntry?.({
          actor: 'local-admin',
          action: 'update-content-packages',
          decision: 'denied',
          detail: { action, package: pkg, outcome: outcome ?? 'unavailable' },
        })
        json(res, 200, { ok: false, error: 'approval-not-granted', outcome: outcome ?? 'unavailable' })
        return
      }
      const applied = agent.applyContentPackages({ packages: next, actor: 'device-approval' })
      if (applied.ok !== true) {
        json(res, 400, { ok: false, error: applied.code ?? 'apply-failed' })
        return
      }
      // 配置帧推给所有在线数据连接；离线设备重连后以 PC settings 为准对齐（手机持久化保底）。
      let sent = 0
      for (const deviceId of controlPlane?.onlineDeviceIds?.() ?? []) {
        const ok = controlPlane.sendFrame(deviceId, { type: 'update_config', config: 'notification_content_packages', packages: applied.packages })
        if (ok) sent += 1
      }
      json(res, 200, { ok: true, packages: applied.packages, added: applied.added, removed: applied.removed, devicesNotified: sent })
      return
    }
    if (route === '/personal-agent/audit.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const limit = Number(search.get('limit') ?? 50)
      json(res, 200, { ok: true, entries: agent?.listAudit?.({ limit }) ?? [] })
      return
    }
    if (route === '/personal-agent/audit/verify' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      json(res, 200, { ok: true, verdict: agent?.verifyAudit?.() ?? { ok: true, entries: 0, brokenAt: null } })
      return
    }
    if (route === '/personal-agent/approvals.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const status = search.get('status')
      const approvals = agent?.listApprovals
        ? agent.listApprovals({
            status: typeof status === 'string' && status !== '' ? status : null,
            limit: Number(search.get('limit') ?? 50),
          })
        : (agent?.pendingApprovals?.() ?? [])
      json(res, 200, { ok: true, approvals })
      return
    }

    if (route === '/personal-agent/approvals/cancel' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = safeJsonParse(await readBody(req))
      const id = Number(body?.id)
      if (!Number.isSafeInteger(id) || id <= 0) {
        jsonError(res, 400, 'invalid-approval-id')
        return
      }
      const agent = deps.personalAgent
      if (!agent?.cancelApproval) {
        jsonError(res, 404, 'approval-not-found')
        return
      }
      const result = agent.cancelApproval(id)
      if (result?.ok !== true) {
        jsonError(res, 404, result?.error ?? 'approval-not-found')
        return
      }
      json(res, 200, { ok: true, aborted: result.aborted === true })
      return
    }

    // ---- Agent Inbox（PRD M9-F2）：结果的持久落点，按状态查询与标记已读 ----
    if (route === '/personal-agent/inbox.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const status = search.get('status')
      const q = search.get('q')
      const items = deps.personalAgent?.listInbox?.({
        status: typeof status === 'string' && status !== '' ? status : null,
        q: typeof q === 'string' && q !== '' ? q : null,
        limit: Number(search.get('limit') ?? 50),
      }) ?? []
      json(res, 200, { ok: true, items })
      return
    }
    if (route === '/personal-agent/inbox/read' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = body === null || body === '' ? {} : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const id = Number(payload.id)
      if (!Number.isFinite(id) || id <= 0) {
        json(res, 400, { ok: false, error: 'invalid-inbox-id' })
        return
      }
      const updated = deps.personalAgent?.markInboxRead?.(id) === true
      json(res, 200, { ok: true, updated })
      return
    }
    if (route === '/personal-agent/inbox/dismiss' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = body === null || body === '' ? {} : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const id = Number(payload.id)
      if (!Number.isFinite(id) || id <= 0) {
        json(res, 400, { ok: false, error: 'invalid-inbox-id' })
        return
      }
      const deleted = deps.personalAgent?.dismissInboxItem?.(id) === true
      json(res, 200, { ok: true, deleted })
      return
    }
    if (route === '/personal-agent/skills.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const query = new URL(req.url, 'http://127.0.0.1').searchParams
      const status = query.get('status')
      const limit = Number(query.get('limit'))
      const skills = deps.personalAgent?.listSkills?.({
        status: status === null || status === '' ? null : status,
        limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
      })
      json(res, 200, { ok: true, skills: Array.isArray(skills) ? skills : [] })
      return
    }
    if ((route === '/personal-agent/skills' || route === '/personal-agent/skills/learn') && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = body === null || body === '' ? {} : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const saved = route === '/personal-agent/skills/learn'
        ? deps.personalAgent?.learnSkillFromDemonstration?.(payload) ?? { ok: false, error: 'personal-agent-unavailable' }
        : deps.personalAgent?.saveSkill?.(payload) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, saved.ok === true ? 200 : 400, saved)
      return
    }
    if ((route === '/personal-agent/skills/promote' || route === '/personal-agent/skills/delete') && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = body === null || body === '' ? {} : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const id = typeof payload.id === 'string' ? payload.id.trim() : ''
      if (id === '') {
        json(res, 400, { ok: false, error: 'invalid-skill-id' })
        return
      }
      const changed =
        route === '/personal-agent/skills/promote'
          ? deps.personalAgent?.promoteSkill?.(id) === true
          : deps.personalAgent?.deleteSkill?.(id) === true
      json(res, 200, { ok: true, changed })
      return
    }
    if (route.startsWith('/personal-agent/skills/') && route.endsWith('/export.json') && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const id = route.slice('/personal-agent/skills/'.length, -'/export.json'.length)
      const result = deps.personalAgent?.exportSkill?.(id) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok === true ? 200 : 404, result)
      return
    }
    if (route === '/personal-agent/skills/enable' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = body === null || body === '' ? {} : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const id = typeof payload.id === 'string' ? payload.id.trim() : ''
      if (id === '') {
        json(res, 400, { ok: false, error: 'invalid-skill-id' })
        return
      }
      if (typeof payload.enabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'enabled-must-be-boolean' })
        return
      }
      const changed = deps.personalAgent?.setSkillEnabled?.(id, payload.enabled) === true
      json(res, 200, { ok: true, changed })
      return
    }
    if (route === '/personal-agent/skills/import' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readBody(req)
      let payload
      try {
        payload = body === null || body === '' ? null : JSON.parse(body)
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const result = deps.personalAgent?.importSkill?.(payload) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok === true ? 200 : 400, result)
      return
    }

    if (route === '/personal-agent/metrics.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, metrics: deps.personalAgent?.metrics?.() ?? null })
      return
    }
    if (route === '/personal-agent/context.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, context: deps.personalAgent?.contextSnapshot?.() ?? null })
      return
    }
    if (route === '/personal-agent/decisions.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const ruleId = search.get('ruleId')
      const outcome = search.get('outcome')
      const sinceRaw = search.get('since')
      const since = sinceRaw === null || sinceRaw === '' ? null : Number(sinceRaw)
      const limit = Number(search.get('limit') ?? 50)
      json(res, 200, {
        ok: true,
        decisions: deps.personalAgent?.listDecisions?.({
          ruleId: ruleId === null || ruleId === '' ? null : ruleId,
          outcome: outcome === null || outcome === '' ? null : outcome,
          since: since !== null && Number.isFinite(since) ? since : null,
          limit,
        }) ?? [],
      })
      return
    }
    if (route === '/personal-agent/events.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const since = Number(search.get('since') ?? 0)
      const limit = Number(search.get('limit') ?? 50)
      const type = search.get('type') || undefined
      json(res, 200, {
        ok: true,
        events: deps.personalAgent?.listEvents?.({
          since: Number.isFinite(since) && since > 0 ? since : undefined,
          type,
          limit,
        }) ?? [],
      })
      return
    }
    if (route === '/personal-agent/events/export.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const since = Number(search.get('since') ?? 0)
      const requested = Number(search.get('limit'))
      // 导出按时间正序，单次上限 2000，默认 500，避免一次拉爆内存。
      const limit = Number.isFinite(requested) && requested > 0 ? Math.min(2000, Math.floor(requested)) : 500
      const type = search.get('type') || undefined
      const events = deps.personalAgent?.listEvents?.({
        since: Number.isFinite(since) && since > 0 ? since : undefined,
        type,
        limit,
      }) ?? []
      json(res, 200, { ok: true, exportedAt: Date.now(), events: [...events].reverse() })
      return
    }
    if (route.startsWith('/personal-agent/artifacts/') && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      // 长结果落盘为 <runId>.md：只接受安全文件名，杜绝路径穿越。
      const name = decodeURIComponent(route.slice('/personal-agent/artifacts/'.length))
      if (!/^[A-Za-z0-9_-]+\.md$/.test(name)) {
        jsonError(res, 400, 'invalid-artifact-name')
        return
      }
      const dir = deps.personalAgentArtifactsDir
      const file = typeof dir === 'string' && dir !== '' ? path.join(dir, name) : ''
      if (file === '' || !fs.existsSync(file)) {
        jsonError(res, 404, 'artifact-not-found')
        return
      }
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' })
      res.end(fs.readFileSync(file, 'utf8'))
      return
    }
    if (route === '/personal-agent/events/replay' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 8 * 1024)
      const result = await deps.personalAgent?.replayEvent?.(body ?? {}) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok ? 200 : (result.error === 'event-not-found' ? 404 : 400), result)
      return
    }
    if (route === '/personal-agent/events/replay-batch' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 8 * 1024)
      const result = await deps.personalAgent?.replayEvents?.(body ?? {}) ?? { ok: false, error: 'personal-agent-unavailable' }
      json(res, result.ok ? 200 : 400, result)
      return
    }
    if (route === '/personal-agent/memory-changes.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const agent = deps.personalAgent
      const key = search.get('key')
      json(res, 200, {
        ok: true,
        changes: agent?.listMemoryChanges?.({ limit: Number(search.get('limit') ?? 50), key: key === null || key === '' ? null : key }) ?? [],
      })
      return
    }
    if (route === '/personal-agent/memory/export.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, memory: deps.personalAgent?.exportMemory?.() ?? null })
      return
    }
    if (route === '/personal-agent/memory/clear' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      // 清空不可撤销：必须显式确认。
      if (body?.confirm !== true) {
        json(res, 400, { ok: false, error: 'confirm-required' })
        return
      }
      json(res, 200, deps.personalAgent?.clearMemory?.() ?? { ok: false, error: 'memory-unavailable' })
      return
    }

    // ---- 控制平面概览（loopback only） ----
    if (route === '/control/status' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const cp = deps.controlPlane
      json(res, 200, {
        ok: true,
        pendingInstructions: cp?.pendingCount?.() ?? 0,
      })
      return
    }

    // ---- 当前设备会话（手机端「解绑本机」用：设备可自证身份、只能撤销自己） ----
    if (route === '/session.json' && method === 'GET') {
      const device = deviceOf(req)
      if (device === undefined) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      json(res, 200, { ok: true, deviceId: device.deviceId, name: device.name })
      return
    }
    if (route === '/session/unbind' && method === 'POST') {
      const device = deviceOf(req)
      if (device === undefined) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      // 只撤销调用方自己：不接受任何 deviceId 参数，杜绝借道撤销他人。
      const ok = pairing.revoke(device.deviceId)
      if (ok) hub.disconnectDevice(device.deviceId)
      json(res, 200, { ok })
      return
    }

    // ---- 双通道：手机可读的候选通道列表（设备 token 鉴权） ----
    // token 不绑域名，切换通道无需重新配对。tailscaleStatus 会起子进程，缓存 60s。
    let tailscaleCache
    let tailscaleCachedAt = 0
    const cachedTailscale = async () => {
      const now = Date.now()
      if (tailscaleCache !== undefined && now - tailscaleCachedAt < 60_000) return tailscaleCache
      try {
        tailscaleCache = await tailscaleStatus()
      } catch {
        tailscaleCache = undefined
      }
      tailscaleCachedAt = now
      return tailscaleCache
    }
    const channelsOf = async () =>
      buildChannels({
        publicBase: await getPublicBase(),
        backupPublicBase: config.backupPublicBase,
        tailscale: await cachedTailscale(),
        edgePort: config.edgePort,
        lanAddress: preferredLanAddress()?.address,
      })
    if (route === '/channels.json' && method === 'GET') {
      // 桌面设置卡片（loopback）与手机（设备 token）都可读取：通道列表只是地址，非凭证。
      const device = deviceOf(req)
      if (device === undefined && !requireLoopback(req)) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      json(res, 200, { ok: true, channels: await channelsOf() })
      return
    }
    // 桌面手动切换：目标必须在白名单内，向在线设备下发 switch_channel 帧。
    if (route === '/channel/switch' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const base = typeof payload.base === 'string' ? payload.base.trim() : ''
      const channels = await channelsOf()
      if (!isAllowedChannel(channels, base)) {
        json(res, 400, { ok: false, error: 'channel-not-allowed' })
        return
      }
      const target = channels.find((c) => c.base === base.replace(/\/+$/, ''))
      const sent = controlPlane?.switchChannel?.(target.base, target.label) ?? 0
      json(res, 200, { ok: true, sent, channel: target })
      return
    }
    // ---- Agent 路由表（PC 设置页可视化编辑；仅 loopback，配置含接入说明不算凭证但也不过手机） ----
    // 读取：桌面设置卡片拉取整表。
    if (agentRouter !== undefined && route === '/agent-router.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, ...agentRouter.get() })
      return
    }
    // 写回：整表替换 Agent 注册表（id 唯一 + 路由引用校验，失败 400 带中文原因）。
    if (agentRouter !== undefined && route === '/agent-router/agents' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      try {
        const payload = await readJsonBody(req)
        const agents = agentRouter.setAgents(payload.agents)
        json(res, 200, { ok: true, agents })
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
      return
    }
    // 写回：整表原子替换（Agent + 路由一起），UI 保存走这条，避免删 Agent 与改路由分步误伤。
    if (agentRouter !== undefined && route === '/agent-router/all' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      try {
        const payload = await readJsonBody(req)
        const next = agentRouter.setAll(payload.agents, payload.routes)
        json(res, 200, { ok: true, ...next })
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
      return
    }
    // 写回：整表替换路由表（兜底规则缺失自动补回）。
    if (agentRouter !== undefined && route === '/agent-router/routes' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      try {
        const payload = await readJsonBody(req)
        const routes = agentRouter.setRoutes(payload.routes)
        json(res, 200, { ok: true, routes })
      } catch (error) {
        json(res, 400, { ok: false, error: String(error?.message ?? error) })
      }
      return
    }
    // 试路由：输入任务文本，返回命中规则与选中 Agent（调试配置用，不执行任何东西）。
    if (agentRouter !== undefined && route === '/agent-router/try' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const result = agentRouter.route(String(payload.task ?? ''))
      json(res, 200, {
        ok: true,
        matched: result.matched?.label ?? null,
        agent: result.agent?.name ?? null,
        fallback: result.fallback?.name ?? null,
      })
      return
    }
    // 恢复出厂：整表回到内置六协作者默认值。
    if (agentRouter !== undefined && route === '/agent-router/reset' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, ...agentRouter.reset() })
      return
    }

    // 手机顶栏「刷新」触发的自愈端点：只允许已配对设备，改服务不需 token 外泄。
    if (route === '/repair' && method === 'POST') {
      const device = deviceOf(req)
      if (device === undefined) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      if (repairingConnection) {
        json(res, 409, { ok: false, error: 'repair-busy' })
        return
      }
      const now = Date.now()
      if (now - lastRepairAt < 10_000) {
        json(res, 429, { ok: false, error: 'repair-cooldown' })
        return
      }
      repairingConnection = true
      lastRepairAt = now
      try {
        const repaired = await repairCloudflaredConnection({ publicBase: await getPublicBase(), attempts: 6 })
        const channels = await channelsOf()
        const lanBase = channels.find((item) => item.kind === 'lan')?.base ?? ''
        // C-11b：服务操作被拒（DSH 未以管理员运行）时给可行动指引，而不是裸错误码。
        const needsAdmin = repaired.ok !== true && repaired.needsAdmin === true
        json(res, 200, {
          ok: repaired.ok,
          changed: repaired.changed,
          reachable: repaired.reachable,
          error: repaired.error,
          needsAdmin,
          ...(needsAdmin
            ? {
                hint: {
                  zh: 'cloudflared 服务操作被系统拒绝。请以管理员身份重启 DSH Desktop 后再试修复。',
                  en: 'The cloudflared service operation was denied. Restart DSH Desktop as administrator, then retry repair.',
                },
              }
            : {}),
          lanBase,
          channels,
        })
      } finally {
        repairingConnection = false
      }
      return
    }

    // ---- 手机触发桌面目录选择：创建工作区时由目录流 occupant 调这里 ----
    // 只在「已配对设备」下可达：edge 已经挡住未配对访客，这里再验一次令牌，
    // 避免桌面 loopback 页面之外的人借道宿主路由弹出系统对话框。
    if (route === '/directory/pick' && method === 'POST') {
      const device = deviceOf(req)
      if (device === undefined) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      if (typeof deps.pickDirectory !== 'function') {
        json(res, 503, { ok: false, error: 'directory-picker-unavailable' })
        return
      }
      if (pickingDirectory) {
        json(res, 409, { ok: false, error: 'directory-picker-busy' })
        return
      }
      pickingDirectory = true
      const controller = new AbortController()
      // 系统对话框可能一直没人理；2 分钟后自动收摊，避免手机端 fetch 永远挂起。
      const timeout = setTimeout(() => controller.abort(new Error('directory-picker-timeout')), 120_000)
      try {
        const chosen = await deps.pickDirectory(controller.signal)
        if (typeof chosen !== 'string' || chosen.length === 0) {
          json(res, 200, { ok: true, path: null, cancelled: true })
          return
        }
        json(res, 200, { ok: true, path: chosen.slice(0, 4096) })
      } catch (error) {
        const code = error?.code ?? error?.name ?? 'directory-picker-failed'
        const message = String(error?.message ?? error).slice(0, 300)
        json(res, 200, { ok: false, error: code, message })
      } finally {
        clearTimeout(timeout)
        pickingDirectory = false
      }
      return
    }

    // ---- SSE 事件流 ----
    if (route === '/events' && method === 'GET') {
      const device = deviceOf(req)
      const loopback = requireLoopback(req)
      if (device === undefined && !loopback) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      const client = hub.add(res, device)
      hub.sendTo(client, { type: 'hello', pendingApprovals: bridge.pendingCount() })
      // 重连回放：断线窗口里错过的审批卡按 requestId 补发（客户端幂等去重）
      bridge.replayRequests((payload) => hub.sendTo(client, payload))
      return
    }

    // ---- 审批决策 ----
    if (route === '/decision' && method === 'POST') {
      const device = deviceOf(req)
      if (device === undefined && !requireLoopback(req)) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      const body = await readBody(req)
      let payload = {}
      try {
        payload = JSON.parse(body ?? '{}')
      } catch {
        json(res, 400, { ok: false, error: 'bad-json' })
        return
      }
      const result = bridge.decide({
        requestId: payload.requestId,
        decision: payload.decision,
        deviceId: device?.deviceId,
      })
      json(res, result.ok ? 200 : 409, { ...result, device: device?.deviceId ?? 'desktop' })
      return
    }

    // ---- 验收探针：可控地制造/结算/静默撤下一条待审批（仅本机 loopback，配对设备不可用） ----
    // 用途：真机验收 15s 倒计时、超时结算通知（reject/allow 两种结局）、409 already-settled
    // 与 unknown-request 的撤卡路径——不依赖宿主会话恰好发起真实审批。
    if (route === '/approval-probe' && method === 'POST') {
      if (!requireLocalProbe(req)) {
        json(res, 403, { ok: false, error: 'local-only' })
        return
      }
      const body = await readJsonBody(req, 16 * 1024)
      const mode = typeof body?.mode === 'string' ? body.mode : 'create'
      if (mode === 'create') {
        try {
          json(res, 200, { ok: true, ...bridge.probeRequest({ sessionId: body?.sessionId, toolName: body?.toolName, args: body?.args }) })
        } catch (error) {
          json(res, 500, { ok: false, error: 'probe-failed', message: String(error?.message ?? error) })
        }
        return
      }
      if (mode === 'settle') {
        const result = bridge.decideProbe({ requestId: body?.requestId, decision: body?.decision ?? 'once' })
        json(res, result.ok ? 200 : 409, result)
        return
      }
      if (mode === 'purge') {
        if (!bridge.isProbe(body?.requestId)) {
          json(res, 403, { ok: false, error: 'not-a-probe' })
          return
        }
        const result = bridge.probePurge(body?.requestId)
        json(res, result.ok ? 200 : 404, result)
        return
      }
      if (mode === 'pending') {
        json(res, 200, { ok: true, pending: bridge.pending() })
        return
      }
      json(res, 400, { ok: false, error: 'bad-mode' })
      return
    }

    // ---- 概览（设置页用；设备与 loopback 都可读，不含敏感令牌） ----
    if (route === '/overview' && method === 'GET') {
      const device = deviceOf(req)
      const loopback = requireLoopback(req)
      if (device === undefined && !loopback) {
        json(res, 401, { ok: false, error: 'pair required' })
        return
      }
      const devices = pairing.listDevices()
      const active = devices.filter((entry) => entry.revoked !== true)
      const online = [...hub.onlineDeviceIds()]
      const onlineSet = new Set(online)
      const activeOnline = active.filter((entry) => onlineSet.has(entry.deviceId))
      const appOnline = activeOnline.filter((entry) => entry.kind === 'app').length
      const webOnline = activeOnline.length - appOnline
      json(res, 200, {
        ok: true,
        loopback,
        publicBase: await getPublicBase(),
        edge: getEdgeStatus(),
        tunnel: tunnelSummary(),
        devices: { total: active.length, online: activeOnline.length, app: appOnline, web: webOnline },
        pendingApprovals: bridge.pendingCount(),
        alwaysRules: always.list().length,
        timeout: { local: config.approvalTimeoutMs, remote: config.approvalTimeoutRemoteMs },
        alwaysScope: config.alwaysScope,
        maxDevices: config.maxDevices,
        clientHalf: deps.clientHello.count,
      })
      return
    }

    // ---- 状态（loopback only） ----
    if (route === '/status' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, {
        ok: true,
        publicBase: await getPublicBase(),
        edge: getEdgeStatus(),
        tunnel: tunnel?.status?.(),
        devices: pairing.listDevices(),
        online: [...hub.onlineDeviceIds()],
        pending: bridge.pending(),
        rules: always.list(),
        clientHalf: deps.clientHello,
        config: {
          approvalTimeoutMs: config.approvalTimeoutMs,
          approvalTimeoutRemoteMs: config.approvalTimeoutRemoteMs,
          alwaysScope: config.alwaysScope,
          maxDevices: config.maxDevices,
          maxAppDevices: config.maxAppDevices,
          maxWebDevices: config.maxWebDevices,
        },
      })
      return
    }

    // ---- 网关日志尾巴（C-2 契约；loopback only）：返回最近 200 行落盘日志 ----
    if (route === '/logs/tail.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const lines = typeof deps.tailGatewayLog === 'function' ? await deps.tailGatewayLog(200) : []
      json(res, 200, { ok: true, lines })
      return
    }

    // ---- 设备列表（桌面管理用；loopback only，永不下发 tokenHash） ----
    if (route === '/devices.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, {
        ok: true,
        devices: pairing.listDevices(),
        online: [...hub.onlineDeviceIds()],
        maxDevices: config.maxDevices,
        maxAppDevices: config.maxAppDevices,
        maxWebDevices: config.maxWebDevices,
        now: Date.now(),
      })
      return
    }

    // ---- 撤销设备 / 规则（loopback only） ----
    if (route === '/devices/revoke' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const ok = pairing.revoke(payload.deviceId)
      // C-12c：撤销即时可感知——断开连接前先给当事设备推一条 system 通知，
      // 避免手机端只看到「连接突然断了」却不知道是被桌面端主动移除。
      if (ok === true) {
        try {
          controlPlane?.notifyDevice?.(payload.deviceId, {
            kind: 'system',
            title: '设备已移除',
            body: '你已被桌面端移除，如需继续使用请重新配对。/ You have been removed from the desktop. Pair again to continue.',
            notificationId: 2110,
          })
        } catch { /* 通知失败不阻塞撤销 */ }
      }
      const closed = ok ? hub.disconnectDevice(payload.deviceId) : 0
      json(res, 200, { ok, closed })
      return
    }
    if (route === '/devices/revoke-all' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      await readJsonBody(req)
      // C-12c：全部撤销前广播一条 system 通知（此刻全部在线设备都是当事方）。
      try {
        controlPlane?.notifyPhone?.({
          kind: 'system',
          title: '全部设备已移除',
          body: '桌面端已撤销全部已配对设备，请重新配对。/ All paired devices have been revoked by the desktop. Please pair again.',
          notificationId: 2111,
        })
      } catch { /* 通知失败不阻塞撤销 */ }
      const count = pairing.revokeAll()
      const closed = hub.disconnectAll()
      json(res, 200, { ok: true, revoked: count, closed })
      return
    }
    if (route === '/devices/purge' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      json(res, 200, { ok: true, purged: pairing.purgeRevoked() })
      return
    }
    if (route === '/rules/revoke' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = safeJsonParse(await readBody(req))
      json(res, 200, { ok: always.revoke(payload.ruleId) })
      return
    }
    // ---- 「始终允许」规则可视化管理（桌面端列表 + 一键清空） ----
    if (route === '/rules.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const rules = always.list()
      json(res, 200, { ok: true, rules, total: rules.length })
      return
    }
    if (route === '/rules/clear' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const total = always.list().length
      always.clear()
      log?.('always rules cleared: %d', total)
      json(res, 200, { ok: true, cleared: total })
      return
    }

    // ---- Tailscale 一键接入（桌面专属：loopback only） ----
    if (route === '/tailscale.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const status = await tailscaleStatus()
      json(res, 200, { ok: true, ...status, edgePort: config.edgePort, publicBase: await getPublicBase() })
      return
    }
    if (route === '/tailscale/action' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const action = String(payload.action ?? '')
      let result
      if (action === 'install') result = await tailscaleInstall()
      else if (action === 'login') result = await tailscaleLogin()
      else if (action === 'funnel') result = await tailscaleEnableFunnel(config.edgePort)
      else if (action === 'funnel-off') result = await tailscaleDisableFunnel()
      else result = { ok: false, error: 'unknown-action' }
      json(res, 200, result)
      return
    }
    if (route === '/tailscale/pin' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const url = typeof payload.publicBase === 'string' ? payload.publicBase.trim().replace(/\/+$/, '') : ''
      if (/^https?:\/\/[^\s]+$/.test(url) !== true) {
        json(res, 400, { ok: false, error: 'bad-url' })
        return
      }
      // 持久化到本地 tunnel.json（不进仓库），并立即应用到运行中的 config。
      try {
        const file = path.join(store.dir, 'tunnel.json')
        let local = {}
        try {
          local = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (local === null || typeof local !== 'object') local = {}
        } catch {
          local = {}
        }
        local.publicBase = url
        fs.writeFileSync(file, JSON.stringify(local, null, 2), { mode: 0o600 })
      } catch {
        /* 落盘失败不影响立即生效 */
      }
      if (typeof setPublicBase === 'function') setPublicBase(url)
      json(res, 200, { ok: true, publicBase: url })
      return
    }

    // ---- 第二公网通道（backupPublicBase）：frpc 由外部托管，插件只发布地址 ----
    if (route === '/backup-public.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const backupPublicBase = typeof config.backupPublicBase === 'string' ? config.backupPublicBase : ''
      json(res, 200, {
        ok: true,
        backupPublicBase,
        reachable: backupPublicBase === '' ? undefined : await probePublic(backupPublicBase),
      })
      return
    }
    if (route === '/backup-public/pin' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const raw = typeof payload.backupPublicBase === 'string' ? payload.backupPublicBase.trim().replace(/\/+$/, '') : ''
      // TCP 隧道映射 HTTP 本地端口时只会给出 http://host:port；公网备用通道允许 http/https。
      if (raw !== '' && /^https?:\/\/[^\s]+$/i.test(raw) !== true) {
        json(res, 400, { ok: false, error: 'backupPublicBase-must-be-http-or-https' })
        return
      }
      try {
        const local = readTunnelFile(store.dir)
        if (raw === '') delete local.backupPublicBase
        else local.backupPublicBase = raw
        writeTunnelFile(store.dir, local)
      } catch {
        /* 落盘失败不影响立即生效 */
      }
      config.backupPublicBase = raw
      json(res, 200, { ok: true, backupPublicBase: raw, reachable: raw === '' ? undefined : await probePublic(raw) })
      return
    }

    // ---- Cloudflare 命名隧道（固定域名）一键接入（桌面 loopback only） ----
    if (route === '/cloudflare.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const file = readTunnelFile(store.dir)
      const cf = await detectCloudflared(config.tunnelBin || 'cloudflared')
      const pub = await getPublicBase()
      const reachable = await probePublic(pub)
      const service = await cloudflaredServiceStatus(config.tunnelBin || 'cloudflared')
      json(res, 200, {
        ok: true,
        cloudflaredInstalled: cf.installed,
        version: cf.version,
        mode: config.tunnelMode,
        publicBase: pub,
        hasToken: typeof file.token === 'string' && file.token.trim() !== '',
        configuredPublicBase: typeof file.publicBase === 'string' ? file.publicBase : undefined,
        reachable,
        serviceManaged: file.serviceManaged === true,
        serviceInstalled: service.installed,
        serviceRunning: service.running,
        watchdog: typeof deps.getWatchdogStatus === 'function' ? deps.getWatchdogStatus() : null,
      })
      return
    }
    // ---- 防火墙守卫（桌面 loopback only）：检测/移除覆盖边缘端口的入站阻止规则 ----
    if (route === '/firewall.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const detection = await detectInboundBlockers({ edgePort: config.edgePort })
      json(res, 200, { ...detection, edgePort: config.edgePort })
      return
    }
    if (route === '/firewall/unblock' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const body = await readJsonBody(req)
      const names = Array.isArray(body.names) ? body.names.filter((n) => typeof n === 'string') : []
      if (names.length === 0) {
        json(res, 400, { ok: false, error: 'names-required' })
        return
      }
      const outcome = await removeInboundBlockers({ names })
      json(res, 200, { ...outcome, remaining: (await detectInboundBlockers({ edgePort: config.edgePort })).blockers })
      return
    }
    if (route === '/cloudflare/setup' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const valid = validateCloudflareSetup(payload)
      if (valid.ok !== true) {
        json(res, 400, { ok: false, error: valid.error })
        return
      }
      const file = readTunnelFile(store.dir)
      file.token = valid.token
      file.publicBase = valid.publicBase
      // 切到 Cloudflare 命名隧道时清掉 SakuraFrp 的模式标记，避免重启后被误恢复为 sakura。
      delete file.mode
      writeTunnelFile(store.dir, file)
      config.tunnelToken = valid.token
      config.publicBase = valid.publicBase
      config.tunnelMode = 'token'
      config.tunnelEnabled = true
      if (typeof setPublicBase === 'function') setPublicBase(valid.publicBase)
      if (typeof rebuildTunnel === 'function') await rebuildTunnel()
      const reachable = await probePublic(valid.publicBase)
      json(res, 200, { ok: true, publicBase: valid.publicBase, reachable })
      return
    }
    if (route === '/cloudflare/clear' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const file = readTunnelFile(store.dir)
      delete file.token
      delete file.publicBase
      writeTunnelFile(store.dir, file)
      config.tunnelToken = ''
      config.publicBase = ''
      config.tunnelMode = 'quick'
      config.tunnelEnabled = true
      if (typeof setPublicBase === 'function') setPublicBase('')
      if (typeof rebuildTunnel === 'function') await rebuildTunnel()
      json(res, 200, { ok: true })
      return
    }
    if (route === '/cloudflare/service-install' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const payload = await readJsonBody(req)
      const file = readTunnelFile(store.dir)
      const resolveToken = () => {
        if (typeof payload.token === 'string' && payload.token.trim() !== '') return payload.token.trim()
        if (typeof file.token === 'string') return file.token.trim()
        return ''
      }
      const resolvePublicBase = () => {
        if (typeof payload.publicBase === 'string' && payload.publicBase.trim() !== '') {
          return payload.publicBase.trim().replace(/\/+$/, '')
        }
        if (typeof file.publicBase === 'string') return file.publicBase.trim()
        return ''
      }
      const token = resolveToken()
      const publicBase = resolvePublicBase()
      if (token.length < 20) {
        json(res, 400, { ok: false, error: 'token-too-short' })
        return
      }
      if (/^https:\/\/[^\s]+$/i.test(publicBase) !== true) {
        json(res, 400, { ok: false, error: 'publicBase-must-be-https' })
        return
      }
      // 先安装系统服务（需管理员权限）；失败则回退为插件托管 token 隧道，不让用户断线。
      const installed = await cloudflaredServiceInstall(token, config.tunnelBin || 'cloudflared')
      if (installed.ok !== true) {
        file.token = token
        file.publicBase = publicBase
        file.serviceManaged = false
        writeTunnelFile(store.dir, file)
        config.tunnelToken = token
        config.publicBase = publicBase
        config.tunnelMode = 'token'
        config.tunnelEnabled = true
        if (typeof setPublicBase === 'function') setPublicBase(publicBase)
        if (typeof rebuildTunnel === 'function') await rebuildTunnel()
        json(res, 200, {
          ok: false,
          error: installed.needsAdmin === true ? 'needs-admin' : 'service-install-failed',
          output: installed.output,
          fallback: 'plugin-managed-token-tunnel',
        })
        return
      }
      // 服务安装成功：隧道交给系统服务托管（开机常驻，与 Desktop 生命周期解耦）。
      file.token = token
      file.publicBase = publicBase
      file.serviceManaged = true
      writeTunnelFile(store.dir, file)
      config.tunnelToken = token
      config.publicBase = publicBase
      config.tunnelMode = 'token'
      config.tunnelEnabled = false
      if (typeof setPublicBase === 'function') setPublicBase(publicBase)
      try {
        await tunnel.stop()
      } catch {
        /* ignore */
      }
      const service = await cloudflaredServiceStatus(config.tunnelBin || 'cloudflared')
      json(res, 200, { ok: true, publicBase, service })
      return
    }
    if (route === '/cloudflare/service-uninstall' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const un = await cloudflaredServiceUninstall(config.tunnelBin || 'cloudflared')
      const file = readTunnelFile(store.dir)
      file.serviceManaged = false
      writeTunnelFile(store.dir, file)
      // 恢复由插件托管 token 隧道（若已配置 token+域名）。
      if (typeof file.token === 'string' && file.token.trim() !== '' && typeof file.publicBase === 'string' && /^https/i.test(file.publicBase)) {
        config.tunnelToken = file.token
        config.publicBase = file.publicBase
        config.tunnelMode = 'token'
        config.tunnelEnabled = true
        if (typeof setPublicBase === 'function') setPublicBase(file.publicBase)
        if (typeof rebuildTunnel === 'function') await rebuildTunnel()
      }
      json(res, 200, { ok: un.ok, output: un.output })
      return
    }

    // ---- SakuraFrp 免费穿透（国内推荐；全部 loopback only） ----
    if (route === '/sakura.json' && method === 'GET') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      const file = readTunnelFile(store.dir)
      const sakura = file.sakura !== null && typeof file.sakura === 'object' ? file.sakura : {}
      const frpc = await detectSakuraBin(config.sakuraBin || 'frpc')
      const pub = await getPublicBase()
      const state = tunnel?.status?.()
      json(res, 200, {
        ok: true,
        frpcInstalled: frpc.installed,
        version: frpc.version ?? '',
        mode: config.tunnelMode,
        publicBase: pub,
        hasKey: typeof sakura.token === 'string' && sakura.token.trim() !== '',
        hasTunnelId: typeof sakura.tunnelId === 'string' && sakura.tunnelId.trim() !== '',
        tunnelId: typeof sakura.tunnelId === 'string' ? sakura.tunnelId : '',
        customDomain: typeof sakura.domain === 'string' ? sakura.domain : '',
        running: state?.running === true,
        url: state?.url ?? '',
        lastError: state?.lastError ?? '',
        reachable: await probeIfPublic(pub),
      })
      return
    }
    if (route === '/sakura/setup' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      if (typeof rebuildTunnel !== 'function') {
        json(res, 503, { ok: false, error: 'rebuild-unavailable' })
        return
      }
      const payload = await readJsonBody(req)
      const token = typeof payload.token === 'string' ? payload.token.trim() : ''
      const tunnelId = typeof payload.tunnelId === 'string' ? payload.tunnelId.trim() : ''
      const choice = payload.domainChoice === 'custom' ? 'custom' : 'auto'
      let domain = typeof payload.domain === 'string' ? payload.domain.trim().replace(/\/+$/, '') : ''
      if (token === '') {
        jsonError(res, 400, 'sakura-token-required')
        return
      }
      if (tunnelId === '') {
        json(res, 400, { ok: false, error: 'sakura-tunnelid-required' })
        return
      }
      if (choice === 'custom') {
        if (/^https?:\/\/[^\s]+$/i.test(domain) !== true) {
          json(res, 400, { ok: false, error: 'sakura-domain-invalid' })
          return
        }
      } else {
        domain = ''
      }
      // 向后兼容：只增删 sakura 键，保留 cloudflare 的 token/publicBase/serviceManaged。
      // file.mode 记录用户在设置页显式选择的隧道模式，供插件重启后恢复（否则会被 token+publicBase 推断覆盖）。
      const file = readTunnelFile(store.dir)
      file.sakura = { token, tunnelId, domain }
      file.mode = 'sakura'
      writeTunnelFile(store.dir, file)
      config.sakuraToken = token
      config.sakuraTunnelId = tunnelId
      config.sakuraDomain = domain
      config.tunnelMode = 'sakura'
      config.tunnelEnabled = true
      // auto 模式清空 publicBase，让 resolvePublicBase 采用 frpc 上报的随机子域。
      config.publicBase = domain
      if (typeof setPublicBase === 'function') setPublicBase(domain)
      await rebuildTunnel()
      const pub = await getPublicBase()
      json(res, 200, { ok: true, publicBase: pub, reachable: await probeIfPublic(pub) })
      return
    }
    if (route === '/sakura/clear' && method === 'POST') {
      if (!requireLoopback(req)) {
        jsonError(res, 403, 'loopback-only')
        return
      }
      if (typeof rebuildTunnel !== 'function') {
        json(res, 503, { ok: false, error: 'rebuild-unavailable' })
        return
      }
      const file = readTunnelFile(store.dir)
      delete file.sakura
      delete file.mode
      writeTunnelFile(store.dir, file)
      config.sakuraToken = ''
      config.sakuraTunnelId = ''
      config.sakuraDomain = ''
      config.tunnelMode = 'quick'
      config.tunnelEnabled = true
      config.publicBase = ''
      if (typeof setPublicBase === 'function') setPublicBase('')
      await rebuildTunnel()
      json(res, 200, { ok: true })
      return
    }

    // ---- PWA：manifest 与图标（同源经 edge 分发；图标不可变，长缓存） ----
    if (route === '/manifest.webmanifest' && method === 'GET') {
      bytes(res, 200, Buffer.from(manifestJson(BASE), 'utf8'), 'application/manifest+json; charset=utf-8', 'no-cache')
      return
    }
    // C-3 契约：最小 service worker（缓存安装壳 + fetch 兜底离线页 + skipWaiting/clientsClaim）。
    // SW 本身不受页面 CSP 约束；no-cache 保证桌面端更新 SW 后手机下次刷新即拿新版。
    if (route === '/sw.js' && method === 'GET') {
      // C-34：SW 脚本在 /plugins/dsh-mobile-bridge/ 下，默认 scope 只能是这个前缀，
      // 管不到宿主页面，manifest 声明的 scope:'/' 与离线兜底都形同虚设。
      // Service-Worker-Allowed 显式授权根 scope；其余响应头与 bytes() 一致。
      const source = Buffer.from(serviceWorkerJs(BASE), 'utf8')
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'content-length': source.length,
        'service-worker-allowed': '/',
      })
      res.end(source)
      return
    }
    if (method === 'GET') {
      const iconMatch = route.match(/^\/icon-(192|512)\.png$/)
      if (iconMatch !== null) {
        bytes(res, 200, iconPng(Number(iconMatch[1])), 'image/png', 'public, max-age=604800, immutable')
        return
      }
      if (route === '/apple-touch-icon.png') {
        bytes(res, 200, iconPng(180, { square: true }), 'image/png', 'public, max-age=604800, immutable')
        return
      }
    }

    json(res, 404, { ok: false, error: 'not-found' })
  }

  const dispose = ctx.webServer.register({ kind: 'prefix', path: BASE, handler, auth: routeAuth })
  return { dispose, handler }
}

export { BASE as ROUTE_BASE, DEVICE_COOKIE }
