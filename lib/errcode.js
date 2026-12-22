// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * C-13：集中 errcode → 双语可行动文案映射。
 *
 * 路由/控制平面的错误响应带 `friendly: { zh, en }`，客户端（A 端）只负责展示，
 * 不再各自拼文案。新增高频错误码时在这里登记；未登记的码不得伪造文案
 * （friendlyError 返回 undefined，响应就不带 friendly 字段）。
 */

/** @type {Record<string, {zh: string, en: string}>} */
export const ERROR_COPY = {
  'loopback-only': {
    zh: '该接口只能在桌面端本机页面使用，手机/外网访问无效。',
    en: 'This endpoint works only from the desktop local page; phone or remote access is not allowed.',
  },
  'binding-unavailable': {
    zh: '绑定密码组件暂不可用，请重启 DSH Desktop 后重试。',
    en: 'The binding password manager is unavailable. Restart DSH Desktop and retry.',
  },
  'binding-password-length': {
    zh: '绑定密码长度需为 6-64 个字符。',
    en: 'The binding password must be 6-64 characters long.',
  },
  'sakura-token-required': {
    zh: '未配置 SakuraFrp 隧道令牌，请在设置里填写后再启用。',
    en: 'The SakuraFrp tunnel token is not set. Fill it in Settings before enabling the tunnel.',
  },
  device_offline: {
    zh: '手机端当前不在线。请打开手机上的 DSH App 并保持连接后重试。',
    en: 'The phone is offline. Open the DSH app on your phone, keep it connected, then retry.',
  },
}

/**
 * @param {string} code
 * @returns {{zh: string, en: string} | undefined}
 */
export function friendlyError(code) {
  const copy = ERROR_COPY[code]
  if (copy === undefined) return undefined
  return { zh: copy.zh, en: copy.en }
}
