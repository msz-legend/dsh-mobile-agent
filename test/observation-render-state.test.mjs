// observationRender 的动作感知透传回归：get_state 的状态字段与 get_ui_tree 的
// 树文本曾被 summarizeObservationData 的观察类白名单整体吞掉（工具面上只剩
// {"attachment":false,"c2Blocked":false}），锁屏/secure 判定在 PC 侧不可见，
// shadow 交还闭环与 UI 操作都被架空。此处锁定修复后的行为。
import test from 'node:test'
import assert from 'node:assert/strict'
import { observationRender } from '../index.js'

function renderText(args, value) {
  const blocks = observationRender(args, value)
  assert.equal(blocks[0].type, 'text')
  return blocks[0].text
}

test('get_state passes locked/secure and coarse state through', () => {
  const text = renderText({ action: 'get_state' }, {
    status: 'ok',
    data: {
      accessibilityOn: true,
      canScreenshot: true,
      screenOn: true,
      screenState: 'on',
      locked: false,
      secure: true,
      foregroundPackage: 'com.android.settings',
    },
  })
  assert.match(text, /^手机操作完成：/)
  const parsed = JSON.parse(text.slice('手机操作完成：'.length))
  assert.equal(parsed.locked, false)
  assert.equal(parsed.secure, true)
  assert.equal(parsed.accessibilityOn, true)
  assert.equal(parsed.screenOn, true)
  assert.equal(parsed.screenState, 'on')
  assert.equal(parsed.canScreenshot, true)
  assert.equal(parsed.foregroundPackage, 'com.android.settings')
})

test('get_ui_tree emits bounded treeText', () => {
  const tree = { class: 'android.view.View', children: [{ class: 'android.widget.Button', text: 'OK' }] }
  const parsed = JSON.parse(renderText({ action: 'get_ui_tree' }, { status: 'ok', data: { tree, truncated: false, nodeCount: 2 } })
    .slice('手机操作完成：'.length))
  assert.equal(typeof parsed.treeText, 'string')
  assert.ok(parsed.treeText.includes('android.widget.Button'))
  assert.equal(parsed.treeTextTruncated, undefined)
  assert.equal(parsed.nodeCount, 2)
})

test('treeText is capped and flagged for huge trees', () => {
  const big = { class: 'root', children: Array.from({ length: 4000 }, (_, i) => ({ class: 'n', text: `x${i}` })) }
  const parsed = JSON.parse(renderText({ action: 'get_ui_tree' }, { status: 'ok', data: { tree: big, truncated: true, nodeCount: 4001 } })
    .slice('手机操作完成：'.length))
  assert.ok(parsed.treeText.length <= 16000)
  assert.equal(parsed.treeTextTruncated, true)
})

test('observe keeps image summary and does not inline treeText', () => {
  const parsed = JSON.parse(renderText({ action: 'observe' }, {
    status: 'ok',
    data: { tree: { class: 'root' }, nodeCount: 1, screenshotRef: 'screenshot://abc', width: 1080, height: 2373 },
  }).slice('手机操作完成：'.length))
  assert.equal(parsed.treeText, undefined)
  assert.equal(parsed.screenshotRef, 'screenshot://abc')
  assert.equal(parsed.locked, undefined)
})

test('c2-blocked and failure renders unchanged', () => {
  const blocked = renderText({ action: 'observe' }, { status: 'c2-blocked', data: { c2: { reason: 'payment-page' } } })
  assert.match(blocked, /^C2 已拦截：payment-page/)
  const fail = renderText({ action: 'get_state' }, { status: 'error', error: { message: 'no device connected' } })
  assert.match(fail, /^手机操作未完成：no device connected/)
})

test('phone_control render derives action from args', () => {
  const parsed = JSON.parse(renderText({ action: 'get_state' }, { status: 'ok', data: { action: 'get_state', locked: true, secure: true } })
    .slice('手机操作完成：'.length))
  assert.equal(parsed.locked, true)
  assert.equal(parsed.secure, true)
})
