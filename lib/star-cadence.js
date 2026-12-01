// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 欢迎卡（要 Star 的那张）的展示节奏。
 *
 * 用户拍板的节奏：**首次安装弹 1 次 → 第 3 天再弹 1 次 → 之后永久不再弹**（总共 2 次）。
 * 期间只要出现「点了 Star 按钮」或「点了不再提醒」，立即永久停止。
 *
 * 为什么落盘而不是放 localStorage：
 *   宿主 `config.dshPort` 默认 0，真实端口由 `scoped.webServer.port` 现取
 *   （index.js 里 `config.dshPort = scoped.webServer.port`）。端口一变 origin 就变，
 *   localStorage 整块清空，节奏状态会被当成全新安装而重新弹卡。
 *   落盘跟 storeDir（默认 ~/.dsh/dsh-mobile-bridge）走，与端口无关。
 *
 * 状态文件：<storeDir>/onboarding.json
 *   { version: 1, star: { timesShown, firstShownAt, lastShownAt, starred, dismissed } }
 *
 * 时间一律用毫秒时间戳；`now` 可注入，便于测试。
 */

/** 第二次展示的间隔：首次展示后 3 天。 */
export const STAR_REMIND_AFTER_MS = 3 * 24 * 60 * 60 * 1000

/** 最多展示次数（首次 + 第 3 天补一次）。 */
export const STAR_MAX_SHOWS = 2

const DEFAULT_STATE = Object.freeze({
  timesShown: 0,
  firstShownAt: 0,
  lastShownAt: 0,
  starred: false,
  dismissed: false,
})

function normalizeState(raw) {
  if (raw === null || typeof raw !== 'object') return { ...DEFAULT_STATE }
  const timesShown = Number.isFinite(raw.timesShown) && raw.timesShown > 0 ? Math.floor(raw.timesShown) : 0
  return {
    timesShown,
    firstShownAt: Number.isFinite(raw.firstShownAt) && raw.firstShownAt > 0 ? raw.firstShownAt : 0,
    lastShownAt: Number.isFinite(raw.lastShownAt) && raw.lastShownAt > 0 ? raw.lastShownAt : 0,
    starred: raw.starred === true,
    dismissed: raw.dismissed === true,
  }
}

export function createStarCadence(options = {}) {
  const store = options.store
  const log = typeof options.log === 'function' ? options.log : () => {}
  const now = typeof options.now === 'function' ? options.now : Date.now
  const remindAfterMs = Number.isFinite(options.remindAfterMs) && options.remindAfterMs > 0
    ? options.remindAfterMs
    : STAR_REMIND_AFTER_MS
  const maxShows = Number.isFinite(options.maxShows) && options.maxShows > 0
    ? Math.floor(options.maxShows)
    : STAR_MAX_SHOWS

  let state = { ...DEFAULT_STATE }

  function hydrate() {
    if (typeof store?.readOnboarding !== 'function') return
    try {
      const raw = store.readOnboarding()
      state = normalizeState(raw?.star)
    } catch (error) {
      log(`[star-cadence] read failed: ${error?.message ?? error}`)
    }
  }

  function persist() {
    if (typeof store?.writeOnboarding !== 'function') return
    try {
      store.writeOnboarding({ version: 1, star: state })
    } catch (error) {
      log(`[star-cadence] write failed: ${error?.message ?? error}`)
    }
  }

  /** 已永久停止（点过 Star 或点过不再提醒）。 */
  function stopped() {
    return state.starred === true || state.dismissed === true
  }

  /**
   * 现在该不该弹欢迎卡。
   * 1. 点过 Star / 点过不再提醒 → 永不弹。
   * 2. 还没弹过 → 弹（首次安装）。
   * 3. 弹过 1 次且已满 3 天 → 弹第二次（且仅第二次）。
   * 4. 其余 → 不弹。
   */
  function shouldShow(at = now()) {
    if (stopped()) return false
    if (state.timesShown >= maxShows) return false
    if (state.timesShown === 0) return true
    const anchor = state.firstShownAt > 0 ? state.firstShownAt : state.lastShownAt
    if (anchor <= 0) return true
    return at - anchor >= remindAfterMs
  }

  /** 记一次展示。返回记完之后的完整状态。 */
  function markShown(at = now()) {
    state.timesShown += 1
    if (state.firstShownAt === 0) state.firstShownAt = at
    state.lastShownAt = at
    persist()
    return snapshot()
  }

  /** 用户点了 Star 按钮：永久停止，不再弹。 */
  function markStarred() {
    state.starred = true
    persist()
    return snapshot()
  }

  /** 用户点了「不再提醒」：永久停止，不再弹。 */
  function markDismissed() {
    state.dismissed = true
    persist()
    return snapshot()
  }

  /** 供 UI 与调试读取的只读快照。 */
  function snapshot() {
    return {
      timesShown: state.timesShown,
      firstShownAt: state.firstShownAt,
      lastShownAt: state.lastShownAt,
      starred: state.starred,
      dismissed: state.dismissed,
      stopped: stopped(),
      maxShows,
      remindAfterMs,
    }
  }

  hydrate()

  return {
    shouldShow,
    markShown,
    markStarred,
    markDismissed,
    snapshot,
    stopped,
  }
}
