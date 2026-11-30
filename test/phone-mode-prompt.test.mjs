// 手机模式系统提示回归测试。
// 关键回归点：DSH 的 SystemPrompt.section() 要求 spec.order 是有限数字，
// 早期实现漏写 order → section() 抛 TypeError → 被外层 catch 吞掉 →
// 「开启 AI 控制手机后只用手机工具」这条规则从未进入 system prompt。
// 本测试用镜像该校验的假 ctx 真实调用 registerPhoneModePrompt，确保段落注册成功。
import assert from 'node:assert/strict'
import { registerPhoneModePrompt, phoneMode } from '../index.js'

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

await test('enabled text restricts to phone tools and spans the whole agent chain', async () => {
  const { ctx, sections } = makeCtx()
  registerPhoneModePrompt(ctx)
  const spec = sections[0]
  const previous = phoneMode.enabled
  phoneMode.enabled = true
  try {
    const text = spec.text()
    assert.match(text, /SYSTEM-LEVEL HARD RULE/)
    assert.match(text, /CARRIED THROUGH THE WHOLE CHAIN/)
    assert.match(text, /every subagent\/fork\/delegation you spawn/)
    assert.match(text, /ONLY these phone-control tools exist right now/)
    assert.match(text, /do NOT use any computer-side tool/)
    assert.match(text, /execute immediately without an approval card/)
    assert.match(text, /C3 high-risk actions/)
    for (const tool of [
      'phone_control', 'run_plan', 'phone_profile', 'phone_learn', 'vision_locate',
    ]) {
      assert.ok(text.includes(tool), `allowed phone tool ${tool} must be named`)
    }
  } finally {
    phoneMode.enabled = previous
  }
})

await test('text re-evaluates when the toggle changes (no stale prompt)', async () => {
  const { ctx, sections } = makeCtx()
  registerPhoneModePrompt(ctx)
  const spec = sections[0]
  const previous = phoneMode.enabled
  try {
    phoneMode.enabled = false
    assert.match(spec.text(), /Phone mode is currently OFF/)
    assert.match(spec.text(), /computer-side tools are hidden/)
    phoneMode.enabled = true
    assert.match(spec.text(), /ONLY these phone-control tools exist right now/)
  } finally {
    phoneMode.enabled = previous
  }
})

console.log(`OK ${passed} phone-mode prompt tests`)
