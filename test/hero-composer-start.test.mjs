// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * client.js installHeroComposerStart（DMB-028：新对话页点输入框自动开当前工作空间
 * 会话）单测。与 ime-suppression.test.mjs 同一套「源码即产物」模式：client.js 无构建、
 * 无导出，这里按花括号配对从源码抽出 installer 全文，注入最小 fake document/window/
 * Element 驱动 click 事件序列。
 *
 * 回归目标：hero 态点输入框不该再拉起原生工作空间 picker（宿主刻意设计），而是
 * 自动开当前工作空间的会话并唤起输入法；同时六个负例必须放行（宽屏、重入冷却、
 * 菜单已开、点在控件上、占位 chip、活跃会话卡）。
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

const installerSrc = extractFunction(source, 'installHeroComposerStart')

/** fake 节点：按语义 flag 匹配 installer 里实际用到的选择器片段。 */
class FakeNode {
  constructor(props = {}) {
    this.attrs = props.attrs ?? {}
    this._textContent = props.textContent ?? ''
    this.children = props.children ?? []
    this.isCard = props.isCard === true
    this.isControl = props.isControl === true
    this.isFolderIcon = props.isFolderIcon === true
    this.isLabel = props.isLabel === true
    this.isMenuItem = props.isMenuItem === true
    this.isEditor = props.isEditor === true
    this.clickCalls = 0
    this.focusCalls = 0
    this.parent = props.parent ?? null
    for (const child of this.children) child.parent = this
  }
  get textContent() {
    return this._textContent
  }
  matches(selector) {
    return matchSelector(this, selector)
  }
  closest(selector) {
    let el = this
    while (el !== null) {
      if (el.matches(selector)) return el
      el = el.parent
    }
    return null
  }
  hasAttribute(name) {
    return name in this.attrs
  }
  getAttribute(name) {
    return this.attrs[name] ?? null
  }
  querySelector(selector) {
    for (const child of this.children) {
      if (child.matches(selector)) return child
      const hit = child.querySelector(selector)
      if (hit !== null) return hit
    }
    return null
  }
  querySelectorAll(selector) {
    const out = []
    for (const child of this.children) {
      if (child.matches(selector)) out.push(child)
      out.push(...child.querySelectorAll(selector))
    }
    return out
  }
  click() {
    this.clickCalls += 1
  }
  focus() {
    this.focusCalls += 1
  }
}

function matchSelector(el, selector) {
  return String(selector)
    .split(',')
    .some((part) => {
      const s = part.trim()
      if (s.includes('data-composer-card')) {
        if (!el.isCard) return false
        return !s.includes('data-composer-session') || el.hasAttribute('data-composer-session')
      }
      if (s.includes('heroWorkspaceRow')) return el.attrs['aria-haspopup'] === 'menu'
      if (s.includes('folder-close')) return el.isFolderIcon
      if (s.includes('workspaceLabel')) return el.isLabel
      if (s.includes('aria-haspopup')) return el.attrs['aria-haspopup'] !== undefined
      if (s.includes('composer-input')) return el.isEditor
      if (s.includes('menuitem') || s.includes('"option"')) return el.isMenuItem
      if (
        s.startsWith('button') ||
        s === 'a' ||
        s === 'input' ||
        s === 'select' ||
        s === 'textarea' ||
        s.includes('[role="button"]')
      ) {
        return el.isControl
      }
      return false
    })
}

/**
 * 构建环境并执行抽出的 installHeroComposerStart。
 * chip（aria-haspopup=menu）内含 folder-close 图标（占位才出现）与 workspaceLabel 文本。
 * registry.activeCard 默认 null，mountActive() 模拟宿主 onPick 之后活跃会话卡才挂载。
 */
function setup({ narrow = true, placeholderChip = false, cardActive = false, chipInCard = true, menuOpen = false } = {}) {
  const card = new FakeNode({ isCard: true, attrs: cardActive ? { 'data-composer-session': 's1' } : {} })
  const icon = new FakeNode({ isFolderIcon: placeholderChip })
  const label = new FakeNode({ isLabel: true, textContent: placeholderChip ? '' : 'dsh-mobile' })
  const chip = new FakeNode({ attrs: { 'aria-haspopup': 'menu', 'aria-label': '选择工作空间' }, children: [icon, label] })
  if (chipInCard) card.children.push(chip), (chip.parent = card)
  const item = new FakeNode({ isMenuItem: true, textContent: 'dsh-mobile' })
  const editor = new FakeNode({ isEditor: true })
  const activeCard = new FakeNode({ isCard: true, attrs: { 'data-composer-session': 'new' }, children: [editor] })
  const openMenu = new FakeNode({})
  const registry = { activeCard: null, menuOpen }
  const handlers = new Map()
  const doc = {
    documentElement: { getAttribute: (name) => (name === 'data-dmb-narrow' ? (narrow ? '1' : '0') : null) },
    querySelector: (selector) => {
      const s = String(selector)
      if (s.includes('role="menu"') || s.includes('role="listbox"')) return registry.menuOpen ? openMenu : null
      if (s.includes('data-composer-session')) return registry.activeCard
      if (s.includes('heroWorkspaceRow')) return chipInCard ? null : chip
      return null
    },
    querySelectorAll: () => [item],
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
  new Function('document', 'window', 'Element', `${installerSrc};\nreturn installHeroComposerStart()`)(doc, win, FakeNode)
  return {
    card,
    chip,
    item,
    editor,
    fire(type, target) {
      const event = {
        target,
        prevented: false,
        preventDefault() {
          this.prevented = true
        },
        stopPropagation() {},
      }
      for (const fn of handlers.get(type) ?? []) fn(event)
      return event
    },
    mountActive() {
      registry.activeCard = activeCard
    },
    runTimers() {
      for (const t of timers.splice(0)) t.fn()
      return timers.length
    },
  }
}

test('hero：窄屏点 hero 卡空白区 → 拦截原生 picker，程序化点 chip 开菜单', () => {
  const env = setup()
  const target = new FakeNode({ parent: env.card })
  const event = env.fire('click', target)
  assert.equal(event.prevented, true, 'preventDefault 压掉宿主整卡 onClick')
  assert.equal(env.chip.clickCalls, 1)
  assert.equal(env.item.clickCalls, 0, '菜单项要等 260ms 定时器，不在同一拍')
})

test('hero：260ms 后点当前工作空间菜单项 → 宿主 onPick 开会话，编辑器挂载即 focus（弹输入法）', () => {
  const env = setup()
  const target = new FakeNode({ parent: env.card })
  env.fire('click', target)
  env.runTimers()
  assert.equal(env.item.clickCalls, 1)
  env.mountActive() // 模拟宿主 onPick 后活跃卡晚一拍挂载 → focusComposer 进入轮询
  const remaining = env.runTimers()
  assert.equal(env.editor.focusCalls, 1, '轮询到活跃编辑器挂载后 focus 唤起输入法')
  assert.equal(remaining, 0, 'focus 成功后轮询停止')
})

test('hero：活跃卡已在菜单点击前挂载 → 直接 focus，无残留定时器', () => {
  const env = setup()
  env.mountActive()
  const target = new FakeNode({ parent: env.card })
  env.fire('click', target)
  env.runTimers()
  assert.equal(env.item.clickCalls, 1)
  assert.equal(env.editor.focusCalls, 1)
})

test('hero 负例：宽屏完全不拦（桌面原生行为不变）', () => {
  const env = setup({ narrow: false })
  const target = new FakeNode({ parent: env.card })
  const event = env.fire('click', target)
  assert.equal(env.chip.clickCalls, 0)
  assert.equal(event.prevented, false)
})

test('hero 负例：点在 chip 等控件上 → 放行（用户就是要开 picker/菜单）', () => {
  const env = setup()
  const event = env.fire('click', env.chip)
  assert.equal(env.chip.clickCalls, 0)
  assert.equal(event.prevented, false)
})

test('hero 负例：占位 chip（从未选过工作空间）→ 放行原生 picker，首次使用不受影响', () => {
  const env = setup({ placeholderChip: true })
  const target = new FakeNode({ parent: env.card })
  const event = env.fire('click', target)
  assert.equal(env.chip.clickCalls, 0)
  assert.equal(event.prevented, false)
})

test('hero 负例：活跃会话卡（有 data-composer-session）→ 完全不干预', () => {
  const env = setup({ cardActive: true })
  const target = new FakeNode({ parent: env.card })
  const event = env.fire('click', target)
  assert.equal(env.chip.clickCalls, 0)
  assert.equal(event.prevented, false)
})

test('hero 负例：已有菜单打开 → 不拦（用户可能只是想关菜单，也防自动化死循环）', () => {
  const env = setup({ menuOpen: true })
  const target = new FakeNode({ parent: env.card })
  const event = env.fire('click', target)
  assert.equal(env.chip.clickCalls, 0)
  assert.equal(event.prevented, false)
})

test('hero 负例：1500ms 重入冷却 —— 自动化窗口内重复点击不叠加', () => {
  const env = setup()
  const target = new FakeNode({ parent: env.card })
  env.fire('click', target)
  env.runTimers()
  assert.equal(env.chip.clickCalls, 1)
  env.fire('click', target)
  env.runTimers()
  assert.equal(env.chip.clickCalls, 1, '冷却期内第二次点击不再触发自动化')
  assert.equal(env.item.clickCalls, 1)
})

test('hero 负例：chip 不在卡内时走 document 级兜底查找，行为一致', () => {
  const env = setup({ chipInCard: false })
  const target = new FakeNode({ parent: env.card })
  env.fire('click', target)
  assert.equal(env.chip.clickCalls, 1)
})
