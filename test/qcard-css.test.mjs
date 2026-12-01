// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/** 契约：client.js 必须包含宿主提问卡片的窄屏适配覆盖规则，以及 rail 空白区展开提示。 */
import assert from 'node:assert/strict'
import fs from 'node:fs'

const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
assert.match(client, /function installQuestionFullscreen/)
assert.match(client, /html\[data-dmb-narrow="1"\] \[data-question-key\]\{/)
// 卡片从对话区上沿（--dmb-q-top，由 writeTopInset 按滚动容器 top 写入）起铺，
// 不再盖住宿主 tab 条与会话头。
assert.match(client, /position:fixed!important;inset:var\(--dmb-q-top,0px\) 0 0 0!important/)
assert.match(client, /--dmb-q-top/)
assert.match(client, /function writeTopInset/)
assert.match(client, /\[data-question-key\] > section > \[data-question-scroll\]\{[\s\S]*?overflow-y:auto!important/)
assert.match(client, /\[data-question-key\] \[data-option-description\][\s\S]*?animation:none!important/)
assert.match(client, /\.dmb-question-back\{/)
assert.match(client, /data-dmb-question/)
assert.match(client, /\[data-dmb-question-minimized="1"\]\{/)
assert.match(client, /root\.setAttribute\(\s*'data-dmb-question-minimized'/)
assert.match(client, /cardMinimized/)
assert.match(client, /\.dmb-rail-hint\{position:fixed/)
assert.match(client, /\[class\*="wnLwla_frame"\]/)
assert.match(client, /\[class\*="wnLwla_card"\]/)
assert.match(client, /\[class\*="wnLwla_body"\]/)
assert.match(client, /html\[data-dmb-narrow="1"\] \.wnLwla_frame\{/)
assert.match(client, /querySelector\('\[class\*="wnLwla_frame"\]'\)/)
assert.match(client, /byClass\(card, 'wnLwla_body'\)/)
assert.match(client, /function installRailOpenShortcut/)
// DMB-020：窄屏模型按钮只保留通用图标，不显示模型短名/推理等级/箭头。
assert.match(client, /button\[aria-label\*="选择模型"\] \[class\*="_triggerLabel"\]/)
assert.match(client, /button\[aria-label\*="选择模型"\] \[class\*="_triggerEffort"\]/)
assert.match(client, /button\[aria-label\*="选择模型"\] > \[class\*="_triggerIcon"\]/)
assert.match(client, /button\[aria-label\*="选择模型"\] \[class\*="_chevron"\]/)
assert.match(client, /\[class\*="_chevron"\]\{display:none !important\}/)
// DMB-024：DMB-023 把 composer 座位钉到底部后，宿主「正在思考」sticky 条仍按老
// 滚动容器算 bottom（实测 147px），白底压住推理卡片末行。归零 bottom 消除遮挡。
assert.match(client, /DMB-024/)
assert.match(client, /html\[data-dmb-narrow="1"\] :has\(> \[data-dsh-claude-part="running-content"\]\)\{\s*bottom:0 !important\}/)
console.log('narrow UI overrides: PASS')
