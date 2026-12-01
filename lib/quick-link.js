// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 扫码 / Deep-link 一键配对：一次性连接码（linkCode）。
 *
 * 与长期绑定密码（binding.js）互补，不替代它：
 *  - 桌面 loopback 生成短期一次性码（默认 6 位数字，5 分钟有效，单次使用）；
 *  - 码编码进 deep-link 二维码：dshmobile://pair/?base=<urlencoded>&code=<code>；
 *  - 手机扫码 / 点 deep-link → POST /pair { code, name } 直接换设备令牌。
 *
 * 安全模型：
 *  - 码只存在内存，不落盘；宿主重启即全部失效，桌面每次点「扫码连接」重新生成；
 *  - 单次使用：verify 成功即从内存移除，重放直接失败；
 *  - 6 位空间 + 5 分钟过期 + routes.js 的 pairLimiter（10 次/分钟/IP）挡暴力破解；
 *  - 生成接口 loopback-only，手机侧无法自行 mint 码。
 */
import crypto from 'node:crypto'

const defaultCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0')

/**
 * @param {object} [options]
 * @param {() => number} [options.now]
 * @param {number} [options.ttlMs] 有效期，默认 5 分钟
 * @param {() => string} [options.randomCode]
 * @param {(message: string) => void} [options.log]
 */
export function createQuickLink({ now = Date.now, ttlMs = 5 * 60_000, randomCode = defaultCode, log = () => {} } = {}) {
  /** @type {Map<string, {createdAt:number, expiresAt:number}>} */
  const codes = new Map()

  const prune = () => {
    const at = now()
    for (const [code, record] of codes) {
      if (record.expiresAt <= at) codes.delete(code)
    }
  }

  /** 生成一个一次性码；同内存内若碰撞则重试（最多 100 次）。 */
  const issue = () => {
    prune()
    let code = String(randomCode())
    let guard = 0
    while (codes.has(code) && guard < 100) {
      code = String(randomCode())
      guard += 1
    }
    const createdAt = now()
    const record = { createdAt, expiresAt: createdAt + ttlMs }
    codes.set(code, record)
    log('quick-link code issued')
    return { code, createdAt, expiresAt: record.expiresAt, ttlMs }
  }

  /** 校验并消费：存在、未过期、未使用才返回 true；任何一次性码只用一次。 */
  const verify = (input) => {
    if (typeof input !== 'string') return false
    const code = input.trim()
    const record = codes.get(code)
    if (record === undefined) return false
    if (record.expiresAt <= now()) {
      codes.delete(code)
      return false
    }
    codes.delete(code)
    log('quick-link code consumed')
    return true
  }

  const describe = () => {
    prune()
    return { pending: codes.size, ttlMs }
  }

  return { issue, verify, describe, prune }
}
