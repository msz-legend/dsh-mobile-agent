// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 手机端画像的 PC 只读镜像（架构 spec §3 / 计划任务 5）。
// 真源在手机 DeviceCapabilityProfile.kt；本模块只做结构校验 + 只读缓存，
// 绝不把画像塞进 system prompt（由 agent 工具按需读取）。

export const PROFILE_FIELDS = Object.freeze([
  'brand', 'oem', 'api', 'accessibility', 'screenshot', 'writeSettings',
  'webView', 'keepAlive', 'installedApps', 'uiTreeReadable', 'manual', 'reasons'
])

const BOOL_FIELDS = new Set(['accessibility', 'screenshot', 'writeSettings', 'uiTreeReadable'])
const STR_FIELDS = new Set(['brand', 'oem', 'webView', 'keepAlive'])

function validate(profile) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return 'profile must be an object'
  for (const field of PROFILE_FIELDS) {
    if (!(field in profile)) return `missing field: ${field}`
  }
  if (!Number.isInteger(profile.api) || profile.api < 0) return 'api must be a non-negative integer'
  for (const f of BOOL_FIELDS) if (typeof profile[f] !== 'boolean') return `${f} must be boolean`
  for (const f of STR_FIELDS) if (typeof profile[f] !== 'string') return `${f} must be string`
  if (!Array.isArray(profile.installedApps) || !profile.installedApps.every((v) => typeof v === 'string'))
    return 'installedApps must be string[]'
  if (!Array.isArray(profile.manual) || !profile.manual.every((v) => typeof v === 'string'))
    return 'manual must be string[]'
  if (!profile.reasons || typeof profile.reasons !== 'object' || Array.isArray(profile.reasons))
    return 'reasons must be an object'
  return null
}

function pick(profile) {
  const out = {}
  for (const f of PROFILE_FIELDS) {
    if (f === 'installedApps' || f === 'manual') out[f] = [...profile[f]]
    else if (f === 'reasons') out[f] = { ...profile.reasons }
    else out[f] = profile[f]
  }
  return out
}

export function createPhoneProfileStore({ log } = {}) {
  let snapshot = null

  function ingest(profile) {
    const error = validate(profile)
    if (error) {
      log?.warn?.(`[phone-profile] reject: ${error}`)
      return { ok: false, error }
    }
    snapshot = { profile: pick(profile), updatedAt: Date.now() }
    log?.info?.(`[phone-profile] stored brand=${profile.brand} api=${profile.api}`)
    return { ok: true }
  }

  function get() {
    if (!snapshot) return { available: false, profile: null, updatedAt: null }
    return { available: true, profile: pick(snapshot.profile), updatedAt: snapshot.updatedAt }
  }

  function describe() {
    const view = get()
    if (!view.available) return '手机能力画像：尚未上报（不可用）'
    const p = view.profile
    const yn = (v) => (v ? 'on' : 'off')
    const manual = p.manual.length ? ` 手动覆盖=[${p.manual.join(',')}]` : ''
    return [
      `手机能力画像：brand=${p.brand || '?'} oem=${p.oem || '?'} api=${p.api}`,
      `accessibility=${yn(p.accessibility)} screenshot=${yn(p.screenshot)} writeSettings=${yn(p.writeSettings)}`,
      `uiTree=${yn(p.uiTreeReadable)} webView=${p.webView || '?'} keepAlive=${p.keepAlive}${manual}`,
      `已装App=[${p.installedApps.join(',')}]`
    ].join('；')
  }

  return { ingest, get, describe }
}
