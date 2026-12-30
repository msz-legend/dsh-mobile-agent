// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 方向二「模型加速与模型压缩」轻量 smoke：
 * 覆盖本仓已有的感知降载路径（UI 树优先 → 避免视觉/云端识图与上传）+ C2 拦截。
 * 范围说明：本 hook 不执行量化/剪枝/蒸馏训练，只验证降载决策链路可运行。
 */
import { chooseStrategy, uiTreeSufficient, allowUploadForPerception } from '../../../lib/perception-router.js'
import { runOss as runOssLayer } from '../oss/acceleration.mjs'

export const run = async ({ oss = false } = {}) => {
  const uiTree = Array.from({ length: 6 }, (_, i) => `{"class":"Button","text":"item-${i}","clickable":true,"enabled":true}`).join(',')
  const sufficient = uiTreeSufficient(uiTree)
  const fast = chooseStrategy({ uiTree, packageName: 'com.example.notes', pageText: '笔记列表' })
  const c2 = chooseStrategy({
    uiTree: '',
    packageName: 'com.tencent.mm',
    pageText: '验证码',
    screenshotAuthorized: true,
    needBbox: true,
  })
  const upload = allowUploadForPerception(c2, { packageName: 'com.tencent.mm', pageText: '验证码' })
  const ok = sufficient === true && fast.strategy === 'ui_tree' && c2.strategy === 'manual' && c2.c2Blocked === true && upload === false
  const result = {
    direction: 'acceleration',
    scope: '感知路由降载 smoke（UI 树优先、C2 禁上传；不含量化/剪枝训练）',
    ok,
    evidence: { uiTreeSufficient: sufficient, uiTreeStrategy: fast.strategy, c2Strategy: c2.strategy, c2UploadAllowed: upload },
  }
  if (oss) result.oss = await runOssLayer()
  return result
}
