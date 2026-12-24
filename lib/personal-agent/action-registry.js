// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 规则动作注册表（PRD M6-F1 / M10-F1）。
 *
 * 规则引擎不再用 if/else 硬编码动作分支：每个动作类型登记一个处理器，
 * 内置 notify / agent / phone 三个，外部可以覆盖或追加自己的动作。
 * 处理器签名：async ({ rule, env, decisions, emit, screenState, deferred }) => void
 * 处理器负责把决策推进 decisions 并 emit（emit 同时广播给桌面/手机）。
 */
export function createActionRegistry(initial = {}) {
  const actions = new Map()

  const set = (name, handler) => {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('invalid-action: name is required')
    if (typeof handler !== 'function') throw new Error(`invalid-action: handler for ${name} must be a function`)
    actions.set(name, handler)
    return api
  }

  const api = {
    set,
    get: (name) => actions.get(name),
    has: (name) => actions.has(name),
    list: () => [...actions.keys()],
    entries: () => [...actions.entries()],
  }

  for (const [name, handler] of Object.entries(initial)) set(name, handler)
  return api
}
