// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 连接通道（双通道：Cloudflare 命名隧道 + Tailscale）。
 *
 * 关键前提：设备 token 不绑域名（lib/pairing.js authenticate 只查 tokenHash），
 * 同一 token 可跨多个域名指向同一台 PC 的 edge:8787 —— 切换通道无需重新配对。
 *
 * 本模块只做纯函数：组装候选通道白名单 + 校验切换目标是否在白名单内（防 SSRF /
 * 把手机指到任意地址）。子进程探测（tailscaleStatus）与缓存由调用方负责注入。
 */
const BASE_RE = /^https?:\/\/[^\s/?#]+/i

/**
 * 从各来源组装通道列表。去重、规范化、只保留 http(s) 绝对地址。
 * @param {{ publicBase?: string, backupPublicBase?: string, tailscale?: object, edgePort?: number, lanAddress?: string }} sources
 * @returns {Array<{ id: string, label: string, kind: string, base: string }>}
 */
export function buildChannels({ publicBase, backupPublicBase, tailscale, edgePort = 8787, lanAddress } = {}) {
  const out = []
  const push = (id, label, kind, base) => {
    if (typeof base !== 'string') return
    const m = base.match(BASE_RE)
    if (m === null) return
    const clean = m[0].replace(/\/+$/, '')
    if (clean === '' || out.some((c) => c.base === clean)) return
    out.push({ id, label, kind, base: clean })
  }

  push('primary', '主通道（自动选择）', 'primary', publicBase)
  // 第二公网通道必须排在 LAN 前：蜂窝网络下 LAN 不可达，主通道 502 时要有真正的公网备胎。
  push('public-backup', '备用公网通道', 'public-backup', backupPublicBase)

  if (tailscale !== undefined && tailscale !== null) {
    push('tailscale-funnel', 'Tailscale 公网 Funnel', 'tailscale', tailscale.funnel?.url)
    push(
      'tailscale-dns',
      'Tailscale 内网域名',
      'tailscale',
      typeof tailscale.dnsName === 'string' && tailscale.dnsName !== '' ? `https://${tailscale.dnsName.replace(/\.$/, '')}/` : undefined,
    )
    push(
      'tailscale-ip',
      'Tailscale 内网 IP',
      'tailscale',
      typeof tailscale.ip === 'string' && tailscale.ip !== '' ? `http://${tailscale.ip}:${edgePort}/` : undefined,
    )
  }

  push('lan', '局域网', 'lan', typeof lanAddress === 'string' && lanAddress !== '' ? `http://${lanAddress}:${edgePort}/` : undefined)

  return out
}

/** 切换目标必须在白名单内（规范化后精确匹配）。 */
export function isAllowedChannel(channels, base) {
  if (typeof base !== 'string') return false
  const clean = base.trim().replace(/\/+$/, '')
  return Array.isArray(channels) && channels.some((c) => c.base === clean)
}
