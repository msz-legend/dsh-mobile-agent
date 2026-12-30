// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * client.js installNoAutoKeyboardOnOpen（IME 抑制）单测。
 *
 * client.js 由宿主浏览器按源文件加载（无构建步骤、无导出），所以「源码即产物」：
 * 这里按花括号配对从源码抽出两个函数直测 ——
 *  - shouldBlurComposerFocus：纯判定函数，决策表全覆盖（零 DOM 依赖）；
 *  - installNoAutoKeyboardOnOpen：整体抽出，注入最小 fake document/window/Element，
 *    驱动 pointerdown/keydown/focusin/click 事件序列验证事件接线与时间窗。
 *
 * 回归目标：流式输出期间宿主 re-mount 反复重聚焦 composer 导致输入法反复弹出；
 * 同时不得误伤 —— 用户主动点输入框要放行，用户正在打字时绝不抢收键盘，
 * 桌面宽屏行为完全不变。
 *
 * DMB_IME_SOURCE：可选的源码路径覆盖（file:// URL），用于对修复前基线（git show HEAD:client.js）
 * 做回归验证 —— 正常运行不需要设置它。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const sourcePath = process.env.DMB_IME_SOURCE ?? '../client.js'
const source = fs.readFileSync(new URL(sourcePath, import.meta.url), 'utf8')

/** 按花括号配对从源码抽出顶层 `function <name>(...) {...}` 全文（跳过字符串与注释）。 */
function extractFunction(src, name) {
  const marker = `function ${name}(`
  const start = src.indexOf(marker)
  assert.ok(start >= 0, `client.js 应包含 ${name}（找不到 ${marker}）`)
  const bodyStart = src.indexOf('{', start)
  let depth = 0
  let quote = null
  let comment = null
  for (let i = bodyStart; i < src.length; i++) {
    const c = src[i]
    const n = src[i + 1]
    if (comment === 'line') {
      if (c === '\n') comment = null
      continue
    }
    if (comment === 'block') {
      if (c === '*' && n === '/') {
        comment = null
        i++
      }
      continue
    }
    if (quote !== null) {
      if (c === '\\') {
        i++
        continue
      }
      if (c === quote) quote = null
      continue
    }
    if (c === '/' && n === '/') {
      comment = 'line'
      i++
      continue
    }
    if (c === '/' && n === '*') {
      comment = 'block'
      i++
      continue
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c
      continue
    }
    if (c === '{') depth++
    if (c === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  assert.fail(`未能按花括号配对抽取 ${name}`)
}

const decisionSrc = extractFunction(source, 'shouldBlurComposerFocus')
const shouldBlurComposerFocus = new Function(`"use strict"; return (${decisionSrc})`)()
const installerSrc = extractFunction(source, 'installNoAutoKeyboardOnOpen')

// ---- 纯判定决策表 ----

test('纯判定：宽屏永不 blur（桌面行为不变）', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: false, isComposer: true, userTypingActive: false, fromComposer: false, now: 1000, suppressUntil: 9000, streamingActive: true }),
    false,
  )
})

test('纯判定：非 composer 聚焦不处理', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: true, isComposer: false, userTypingActive: false, fromComposer: false, now: 1000, suppressUntil: 9000, streamingActive: true }),
    false,
  )
})

test('纯判定：用户打字窗口内绝不 blur（优先级最高：流式期/抑制窗内也不抢键盘）', () => {
  const base = { narrow: true, isComposer: true, userTypingActive: true, fromComposer: false, now: 1000, suppressUntil: 9000, streamingActive: true }
  assert.equal(shouldBlurComposerFocus(base), false)
  assert.equal(shouldBlurComposerFocus({ ...base, streamingActive: false }), false, '非流式也不 blur')
})

test('纯判定：指针刚点过 composer（用户主动聚焦）→ 放行', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: true, isComposer: true, userTypingActive: false, fromComposer: true, now: 1000, suppressUntil: 9000, streamingActive: true }),
    false,
  )
})

test('纯判定：点开会话 2s 抑制窗内 → blur（原行为保留）', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: true, isComposer: true, userTypingActive: false, fromComposer: false, now: 1000, suppressUntil: 3000, streamingActive: false }),
    true,
  )
})

test('纯判定：流式期 re-mount 重聚焦 → blur（2s 窗外也生效，本次修复）', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: true, isComposer: true, userTypingActive: false, fromComposer: false, now: 100000, suppressUntil: 0, streamingActive: true }),
    true,
  )
})

test('纯判定：窗外且非流式 → 不 blur（保守，不扩大打击面）', () => {
  assert.equal(
    shouldBlurComposerFocus({ narrow: true, isComposer: true, userTypingActive: false, fromComposer: false, now: 100000, suppressUntil: 0, streamingActive: false }),
    false,
  )
})

// ---- 事件接线（fake DOM）----

/** fake Element：按语义 flag 匹配 client.js 里实际用到的选择器。 */
class FakeElement {
  constructor(flags = {}) {
    this.isComposer = flags.isComposer === true
    this.isComposerCard = flags.isComposerCard === true
    this.isSessionRow = flags.isSessionRow === true
    this.isControl = flags.isControl === true
    this.isStreamingHost = flags.isStreamingHost === true
    this.parent = flags.parent ?? null
    this.blurCalls = 0
  }
  matches(selector) {
    return matchesSelector(this, selector)
  }
  closest(selector) {
    let el = this
    while (el !== null) {
      if (matchesSelector(el, selector)) return el
      el = el.parent
    }
    return null
  }
  contains(node) {
    let el = node
    while (el !== null) {
      if (el === this) return true
      el = el.parent
    }
    return false
  }
  blur() {
    this.blurCalls += 1
  }
}

function matchesSelector(el, selector) {
  return String(selector)
    .split(',')
    .some((part) => {
      const s = part.trim()
      if (s.includes('composer-input')) return el.isComposer
      if (s.includes('data-composer-card')) return el.isComposerCard
      if (s.includes('_sessionRow')) return el.isSessionRow
      if (s.startsWith('button') || s.includes('menuitem')) return el.isControl
      if (s.includes('data-phase') || s.includes('data-content-phase')) return el.isStreamingHost
      return false
    })
}

/**
 * 构建环境并执行抽出的 installNoAutoKeyboardOnOpen。
 * 返回 fire(type, target)（按注册顺序触发事件）与 runTimers()（清空 fake 定时器队列）。
 */
function setup({ narrow = true, streaming = false } = {}) {
  const documentElement = new FakeElement()
  documentElement.getAttribute = (name) => (name === 'data-dmb-narrow' ? (narrow ? '1' : '0') : null)
  // composer 挂在 composer 卡片下（宿主 DOM：卡 > 编辑器），markPointer 的新判定
  // 「指针是否落在卡片上」依赖这层父子关系。
  const card = new FakeElement({ isComposerCard: true })
  const composer = new FakeElement({ isComposer: true, parent: card })
  const streamingHost = streaming ? new FakeElement({ isStreamingHost: true }) : null
  const handlers = new Map()
  const doc = {
    documentElement,
    activeElement: null,
    querySelector: (selector) => (streamingHost !== null && matchesSelector(streamingHost, selector) ? streamingHost : null),
    addEventListener: (type, fn) => {
      if (!handlers.has(type)) handlers.set(type, [])
      handlers.get(type).push(fn)
    },
  }
  const timers = []
  const win = {
    setTimeout: (fn, delay) => {
      timers.push({ fn, delay })
      return timers.length
    },
  }
  // installNoAutoKeyboardOnOpen() 无显式返回（宿主调用时以副作用注册监听器），直接调用即可。
  new Function('document', 'window', 'Element', `${installerSrc};\nreturn installNoAutoKeyboardOnOpen()`)(doc, win, FakeElement)
  return {
    doc,
    composer,
    card,
    fire(type, target) {
      for (const fn of handlers.get(type) ?? []) fn({ target })
    },
    runTimers() {
      for (const t of timers.splice(0)) t.fn()
      return timers.length
    },
    timerDelays: () => timers.map((t) => t.delay),
  }
}

/** 用可推进的假时钟包住场景（client.js 全部走 Date.now，桩掉后时间窗可精确验证）。 */
function withClock(initial, run) {
  const RealDate = Date
  let now = initial
  class FakeDate extends RealDate {}
  FakeDate.now = () => now
  globalThis.Date = FakeDate
  try {
    return run({
      advance(ms) {
        now += ms
      },
    })
  } finally {
    globalThis.Date = RealDate
  }
}

test('wiring：流式期宿主重聚焦 composer → 立即 blur（修复前此处不 blur，即本次回归点）', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: true })
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 1)
  })
})

test('wiring：用户点输入框（pointerdown 在 composer 内 1500ms 内）→ 放行不 blur', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: true })
    env.fire('pointerdown', env.composer)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0)
  })
})

test('wiring：流式期宿主整卡 re-mount —— 点过旧卡（旧节点）后新 composer 节点聚焦也放行（输入法反复弹退修复点）', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: true })
    env.fire('pointerdown', env.composer) // 用户点的是 re-mount 前的旧节点
    const newComposer = new FakeElement({ isComposer: true, parent: env.card })
    env.fire('focusin', newComposer) // 宿主 programmatic 聚焦的是替换后的新节点
    assert.equal(newComposer.blurCalls, 0, '卡片布尔判定与节点身份无关，跨 re-mount 放行')
  })
})

test('wiring：流式期整卡 re-mount 且用户没点过 → 新节点聚焦仍被抑制（不扩大打击面）', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: true })
    const newComposer = new FakeElement({ isComposer: true, parent: env.card })
    env.fire('focusin', newComposer)
    assert.equal(newComposer.blurCalls, 1, '无指针记录时流式期抑制保持原样')
  })
})

test('wiring：用户正在打字 → 流式期重聚焦不 blur；打字窗口（5s）过后恢复 blur', () => {
  withClock(1000000, ({ advance }) => {
    const env = setup({ narrow: true, streaming: true })
    env.fire('keydown', env.composer)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0, '打字中不被抢键盘')
    advance(5001)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 1, '打字窗口过期后恢复抑制')
  })
})

test('wiring：打字窗口精确边界 —— input 续窗 4999ms 内放行，5001ms 后恢复抑制', () => {
  withClock(1000000, ({ advance }) => {
    const env = setup({ narrow: true, streaming: true })
    env.fire('input', env.composer) // input 事件同样续窗
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0)
    advance(4999)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0, '窗口内（距续窗 4999ms）仍放行')
    advance(2)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 1, '窗口过期（5001ms）恢复抑制')
  })
})

test('wiring：宽屏下流式期聚焦 → 不 blur（桌面行为完全不变）', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: false, streaming: true })
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0)
  })
})

test('wiring：非流式且窗外 → 不 blur（规则保守，不扩大打击面）', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: false })
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0)
  })
})

test('wiring：点开会话行 → 2s 抑制窗内 blur（原行为保留）+ 0/120/350/800ms 定时清扫', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: false })
    const row = new FakeElement({ isSessionRow: true })
    env.fire('click', row)
    env.composer.parent = row // 宿主逻辑里 click 目标在行内
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 1, '抑制窗内立即失焦（无需流式期）')
    assert.deepEqual(env.timerDelays(), [0, 120, 350, 800], '四个定时清扫点保留')
    env.doc.activeElement = env.composer
    env.runTimers()
    assert.ok(env.composer.blurCalls >= 1, '定时清扫仍会 blur activeElement')
  })
})

test('wiring：点会话行后用户主动点 composer → 撤销抑制，不 blur', () => {
  withClock(1000000, () => {
    const env = setup({ narrow: true, streaming: false })
    const row = new FakeElement({ isSessionRow: true })
    env.fire('click', row)
    env.fire('pointerdown', env.composer)
    env.fire('focusin', env.composer)
    assert.equal(env.composer.blurCalls, 0, 'pointerdown 撤销抑制（原行为等价保留）')
  })
})
