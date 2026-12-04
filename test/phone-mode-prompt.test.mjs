// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

// 手机模式系统提示回归测试。
// 关键回归点 1：DSH 的 SystemPrompt.section() 要求 spec.order 是有限数字，
// 早期实现漏写 order → section() 抛 TypeError → 被外层 catch 吞掉 →
// 「开启 AI 控制手机后只用手机工具」这条规则从未进入 system prompt。
// 关键回归点 2：手机模式是**会话级**的，text(context) 必须按 context.agent 判定，
// 不能再读进程级开关（否则开一个会话就把所有会话的提示词都改掉）。
import assert from 'node:assert/strict'
import { attachPhoneModeStore, registerPhoneModePrompt, setPhoneMode } from '../index.js'
import { createPhoneModeStore } from '../lib/phone-mode-store.js'

let passed = 0
const test = async (name, fn) => {
  await fn()
  passed += 1
  console.log('PASS', name)
}

// 构造一个带 inject + systemPrompt.section 的假 ctx，section() 复刻真实 DSH 校验。
function makeCtx() {
  const sections = []
  const api = {
    section(spec) {
      // 与 @deepseek-ai/dsh-system-prompt/src/index.ts:485-494 一致
      if (!Number.isFinite(spec?.order)) {
        throw new TypeError(`prompt section "${spec?.name}" order must be a finite number`)
      }
      sections.push(spec)
      let disposed = false
      return () => { disposed = true }
    },
  }
  const ctx = {
    inject(deps, cb) {
      assert.deepEqual(deps, ['systemPrompt'])
      cb({ systemPrompt: api })
    },
  }
  return { ctx, sections }
}

const ON = 'session-on'
const OFF = 'session-off'
const ctxOf = (id) => ({ agent: { id } })

attachPhoneModeStore(createPhoneModeStore({}))
setPhoneMode(ON, true)
setPhoneMode(OFF, false)

try {
  await test('registers a section with a finite order (no silent drop)', async () => {
    const { ctx, sections } = makeCtx()
    const dispose = registerPhoneModePrompt(ctx)
    assert.ok(dispose, 'registerPhoneModePrompt should return a disposer')
    assert.equal(sections.length, 1, 'section must actually be registered')
    const spec = sections[0]
    assert.equal(spec.name, 'dsh-mobile-bridge-phone-control')
    assert.ok(Number.isFinite(spec.order), 'order must be finite, otherwise DSH throws')
    assert.equal(typeof spec.text, 'function', 'text must stay dynamic for live toggle')
    dispose()
  })

  await test('enabled text declares ADDITIVE phone tools, scoped to this session only', async () => {
    const { ctx, sections } = makeCtx()
    registerPhoneModePrompt(ctx)
    const spec = sections[0]
    const text = spec.text(ctxOf(ON))
    assert.match(text, /ADDITIVE/)
    assert.match(text, /SESSION-SCOPED ONLY/)
    assert.match(text, /additionally available/)
    // 追加式：必须明确电脑端工具仍然可用，而不是「禁止使用电脑端工具」。
    assert.match(text, /remain fully usable/)
    assert.doesNotMatch(text, /do NOT use any computer-side tool/)
    assert.doesNotMatch(text, /ONLY these phone-control tools exist right now/)
    assert.match(text, /execute immediately without an approval card/)
    assert.match(text, /C3 high-risk actions/)
    assert.match(text, /matching verified skill use skill_run/)
    assert.match(text, /prefer phone_flow/)
    assert.match(text, /OCR or Set-of-Marks explicitly only when needed/)
    // 用户拍板「不继承」：不能再宣称覆盖子代理/派生会话。
    assert.doesNotMatch(text, /CARRIED THROUGH THE WHOLE CHAIN/)
    assert.doesNotMatch(text, /every subagent\/fork\/delegation you spawn/)
    for (const tool of [
      'phone_control', 'run_plan', 'phone_profile', 'phone_learn', 'vision_locate',
    ]) {
      assert.ok(text.includes(tool), `allowed phone tool ${tool} must be named`)
    }
  })

  await test('text re-evaluates per session (no stale prompt, no cross-session leak)', async () => {
    const { ctx, sections } = makeCtx()
    registerPhoneModePrompt(ctx)
    const spec = sections[0]
    assert.match(spec.text(ctxOf(OFF)), /Phone mode is currently OFF/)
    assert.match(spec.text(ctxOf(OFF)), /computer-side tools keep working as usual/)
    assert.match(spec.text(ctxOf(ON)), /ADDITIVE/)

    // 同一个 spec，两个会话同时取文案：互不影响。
    setPhoneMode(OFF, true)
    try {
      assert.match(spec.text(ctxOf(OFF)), /ADDITIVE/)
      assert.match(spec.text(ctxOf(ON)), /ADDITIVE/)
      setPhoneMode(ON, false)
      assert.match(spec.text(ctxOf(ON)), /Phone mode is currently OFF/)
      assert.match(spec.text(ctxOf(OFF)), /ADDITIVE/)
    } finally {
      setPhoneMode(OFF, false)
      setPhoneMode(ON, true)
    }

    // 没有 agent（诊断等场景）一律按关闭处理，最小权限。
    assert.match(spec.text(), /Phone mode is currently OFF/)
    assert.match(spec.text({}), /Phone mode is currently OFF/)
  })
} finally {
  attachPhoneModeStore(null)
}

console.log(`OK ${passed} phone-mode prompt tests`)
