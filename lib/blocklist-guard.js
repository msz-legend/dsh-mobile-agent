// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * C2 禁止学习黑名单（BlocklistGuard）。
 *
 * 规则（2026-11-28 用户决断 Q3 + C2）：
 *   - App 包名黑名单 + 页面关键词兜底；
 *   - 微信/通讯录/短信/支付/密码类页面禁止学习；
 *   - 命中 → 不截图上传、不写配方、不自动通过；误判走保守不上传；
 *   - C2 检查在截图前 + 学习前；不进 AppMemory；不与 C3 混淆（C3=禁止执行，C2=禁止学习）。
 *
 * 不持久化任何截图/凭证；纯函数，便于单测。
 */

// ---- App 包名黑名单（C2）----
// 微信 / 通讯录 / 短信 / 支付 / 密码管理类；具体包名是显式保守清单，非穷举。
export const BLOCKED_PACKAGES = new Set([
  // 微信
  'com.tencent.mm',
  // 通讯录
  'com.android.contacts',
  'com.google.android.contacts',
  'com.huawei.contacts',
  // 短信
  'com.android.mms',
  'com.android.messaging',
  'com.google.android.apps.messaging',
  'com.huawei.mms',
  // 支付 / 经济
  'com.tencent.mm.plugin.collect.reward',
  'com.eg.android.AlipayGphone',
  'com.alipay.mobile',
  'com.unionpay',
  'com.jd.pay',
  'com.tencent.qqmusicpay',
  // 密码管理
  'com.android.passwordsafe',
  'com.lastpass',
  'com.onepassword',
  'com.bitwarden',
  'com.keepersecurity',
  'com.google.android.apps.authenticator2',
])

// ---- 页面关键词兜底（C2）----
export const BLOCKED_PAGE_KEYWORDS = [
  // 密码 / 验证码 / 登录
  '密码', 'password', 'passwd', 'pwd',
  '登录', 'login', 'sign in', 'signin', 'log in',
  '验证码', 'verification code', 'verify code', 'otp', 'captcha', '验证',
  // 银行 / 支付 / 转账
  '银行', 'bank', '支付', 'payment', 'pay now', '付款', '转账', 'transfer',
  '收款', '余额', 'recharge', '充值', '提现', 'withdraw',
  // 经济往来
  '付款', '下单支付', '确认付款',
]

const norm = (s) => String(s ?? '').toLowerCase()

/** 包名是否在 C2 黑名单。 */
export const isBlockedPackage = (packageName) => {
  const p = norm(packageName).trim()
  if (p === '') return false
  if (BLOCKED_PACKAGES.has(p)) return true
  // 通配：微信/支付/银行/密码相关子包保守拦截
  return (
    p.includes('tencent.mm') ||
    p.includes('alipay') ||
    p.includes('unionpay') ||
    p.includes('pay') ||
    p.includes('bank') ||
    p.includes('password') ||
    p.includes('passwordsafe')
  )
}

/** 页面文本是否含 C2 关键词（保守：命中即禁止学习/上传）。 */
export const hasBlockedKeyword = (pageText) => {
  const t = norm(pageText)
  if (t === '') return false
  return BLOCKED_PAGE_KEYWORDS.some((kw) => t.includes(norm(kw)))
}

/**
 * C2 综合判定：是否允许学习/上传该页面。
 * @param {{packageName?: string, pageText?: string}} info
 * @returns {{ allowed: boolean, reason?: string }}
 */
export const checkPageAllowed = (info = {}) => {
  const packageName = info.packageName ?? info.package ?? ''
  const pageText = info.pageText ?? info.text ?? info.tree ?? ''
  if (isBlockedPackage(packageName)) {
    return { allowed: false, reason: 'c2-blocked-package' }
  }
  if (hasBlockedKeyword(pageText)) {
    return { allowed: false, reason: 'c2-blocked-keyword' }
  }
  return { allowed: true }
}

/** 截图上传前 C2 检查（保守不上传）。 */
export const allowScreenshotUpload = (info) => checkPageAllowed(info).allowed
