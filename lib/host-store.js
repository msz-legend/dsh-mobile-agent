// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * HOST store 统一入口（仅限 CLI 脚本使用）。
 *
 * 2026-12-11 双根统一：recipes 与 skills 都落 <homedir()>/.dsh/dsh-mobile-bridge/app-memory/。
 * DSH harness 会给子进程注入 DSH_PROFILE_DIR（指向 profile 目录），CLI 若不剥掉它
 * 会读到 profile 的陈旧 store。网关进程没有该变量，回落路径与本模块一致（见
 * lib/app-memory-store.js 与 lib/skill-store.js 的根解析）。
 */
import { homedir } from 'node:os'
import path from 'node:path'

/** 解析并返回统一 app-memory 根；调用方通常不需要传参。 */
export function hostAppMemoryDir({ profileDir } = {}) {
  const base = profileDir ?? process.env.DSH_HOST_PROFILE_DIR_OVERRIDE ?? path.join(homedir(), '.dsh')
  return path.join(base, 'dsh-mobile-bridge', 'app-memory')
}

/**
 * 打开两个 store，都指向统一根。
 * 默认剥离 harness 注入的 DSH_PROFILE_DIR（与 scripts/write-recipe-for-migration.mjs 同一手法），
 * 传 {keepProfileDir:true} 可保留（用于面向 profile 的调试）。
 */
export async function openHostStores({ keepProfileDir = false, log = () => {} } = {}) {
  if (!keepProfileDir) delete process.env.DSH_PROFILE_DIR
  const [{ createAppMemoryStore }, { createSkillStore }] = await Promise.all([
    import('./app-memory-store.js'),
    import('./skill-store.js'),
  ])
  const dir = hostAppMemoryDir()
  const appMemory = createAppMemoryStore({ log })
  const skillStore = createSkillStore({ filePath: path.join(dir, 'skills.json'), log })
  return { dir, appMemory, skillStore }
}
