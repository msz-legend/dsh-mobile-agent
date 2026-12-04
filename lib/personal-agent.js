// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import { createRuleEngine } from './personal-agent/rule-engine.js'
import { createRulesStore } from './personal-agent/rules-store.js'

/**
 * Personal Agent 入口。只暴露三件事：
 * - handle(eventFrame)：手机侧事件入口（control-plane 调用）
 * - listRules/upsertRule/removeRule：本机规则管理
 * - state()：SSE/调试用状态
 */
export function createPersonalAgent({
  log = () => {},
  notify = async () => {},
  executePlan = async () => ({}),
  rulesFilePath,
  now = Date.now,
} = {}) {
  const rulesStore = createRulesStore({ filePath: rulesFilePath, log })
  const engine = createRuleEngine({ rulesStore, log, notify, executePlan, now })

  return {
    rulesStore,
    engine,
    handle: (rawEvent) => engine.handle(rawEvent),
    listRules: () => rulesStore.list(),
    upsertRule: (rule) => rulesStore.upsert(rule),
    removeRule: (id) => rulesStore.remove(id),
    state: () => ({
      screenState: engine.getScreenState(),
      deferredCount: engine.deferredCount(),
      rulesPath: rulesStore.filePath,
      recentDecisions: engine.history(),
    }),
  }
}
