// SPDX-License-Identifier: Apache-2.0
// Compute SkillReplayPrecheck.page-signature-v1 fingerprint from a captured UI tree.
import { readFileSync } from 'node:fs'

const file = process.argv[2]
if (!file) throw new Error('usage: node compute-page-fingerprint.mjs <tree.json> [packageName]')
const doc = JSON.parse(readFileSync(file, 'utf8'))
// 接受两种输入：完整 invoke 响应 {data:{tree}} 或裸树对象（ConvertTo-Json 落盘形态）
const whole = doc.data?.tree ?? doc

// 设备端 SkillReplayPrecheck 用 rootInActiveWindow（仅前台 App 窗口），
// 而 get_ui_tree 返回合成多窗口树（含 systemui 状态栏）。要复现设备端指纹，
// 必须只取目标包名的子树。
const pkg = process.argv[3] ?? 'com.sina.mail.free'
function pickByPackage(node) {
  if (node?.package === pkg) return node
  for (const child of node?.children ?? []) {
    const hit = pickByPackage(child)
    if (hit) return hit
  }
  return null
}
const tree = whole.package === pkg ? whole : pickByPackage(whole)
if (!tree) throw new Error(`no subtree with package ${pkg}`)

const markers = []
let nodes = 0
let truncated = false

function visit(node, depth) {
  if (truncated || markers.length >= 600) {
    truncated = true
    return
  }
  nodes++
  if (nodes > 600) {
    truncated = true
    return
  }
  const cls = typeof node?.class === 'string' ? node.class : ''
  const rid = typeof node?.resourceId === 'string' ? node.resourceId : ''
  if (cls !== '') markers.push(`class:${cls}`)
  if (rid !== '') markers.push(`rid:${rid}`)
  if (markers.length >= 600) {
    truncated = true
    return
  }
  if (depth >= 20) {
    if (Array.isArray(node?.children) && node.children.length > 0) truncated = true
    return
  }
  for (const child of node?.children ?? []) visit(child, depth + 1)
}

visit(tree, 0)
const classes = [...new Set(markers.filter((m) => m.startsWith('class:')).map((m) => m.slice(6)))].sort()
const resourceIds = [...new Set(markers.filter((m) => m.startsWith('rid:')).map((m) => m.slice(4)))].sort()
const stable = [...classes, ...resourceIds.map((r) => `rid:${r}`)].sort()
let h = 2166136261 >>> 0
for (const marker of stable) {
  for (let i = 0; i < marker.length; i++) {
    h = ((h ^ marker.charCodeAt(i)) >>> 0) * 16777619 >>> 0
  }
  h = ((h ^ 0x2c) >>> 0) * 16777619 >>> 0
}
console.log(JSON.stringify({ truncated, nodes, markerCount: markers.length, classCount: classes.length, resourceIdCount: resourceIds.length, fingerprint: `fp-${h.toString(36)}`, resourceIds }, null, 2))
