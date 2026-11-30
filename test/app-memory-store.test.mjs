// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'

import { createAppMemoryStore, containsSensitive, normalizeRecipe } from '../lib/app-memory-store.js'

/** 内存 fs 模拟（原子写）。 */
const makeFs = () => {
  const files = new Map()
  return {
    files,
    mkdir: async () => {},
    readFile: async (p) => {
      if (!files.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return files.get(p)
    },
    writeFile: async (p, data) => { files.set(p, data) },
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from) },
  }
}

const recipe = (over = {}) => ({
  id: 'r1', app: 'com.example.market', page: 'search', fingerprint: 'fp-1', intent: '搜索 App',
  status: 'verified', source: 'demonstration',
  steps: [{ cap: 'launch_app', args: { package: 'com.example.market' } }, { cap: 'tap', args: { selector: { by: 'text', value: '搜索' } } }],
  ...over,
})

test('M1: save + listVerified only verified', async () => {
  const fs = makeFs()
  const store = createAppMemoryStore({ dir: '/fake', fs })
  await store.save(recipe())
  await store.save(recipe({ id: 'r2', status: 'uncertain' }))
  assert.equal((await store.listVerified()).length, 1)
  assert.equal((await store.listAll()).length, 2)
})

test('M2: sensitive fields rejected (no credentials stored)', async () => {
  const fs = makeFs()
  const store = createAppMemoryStore({ dir: '/fake', fs })
  assert.equal(await store.save(recipe({ steps: [{ cap: 'input_text', args: { text: '密码 123456' } }] })), null)
  assert.equal(await store.save(recipe({ password: 'x' })), null)
  assert.equal(await store.save(recipe({ steps: [{ cap: 'input_text', args: { password: 'x' } }] })), null)
  assert.equal((await store.listAll()).length, 0)
})

test('M3: C2 page not stored (caller passes page fingerprint only; sensitive flags rejected)', async () => {
  assert.equal(containsSensitive({ pageText: '支付密码' }), true)
  assert.equal(containsSensitive({ fingerprint: 'fp-1' }), false)
  const r = normalizeRecipe(recipe({ page: '支付' }))
  assert.ok(r) // 单纯页面名不含凭证不在此模块拦截；C2 由 perception/blocklist 在写入前拦截
})

test('M4: setStatus + remove + export', async () => {
  const fs = makeFs()
  const store = createAppMemoryStore({ dir: '/fake', fs })
  await store.save(recipe({ status: 'uncertain' }))
  assert.equal(await store.setStatus('r1', 'verified'), true)
  assert.equal((await store.listVerified()).length, 1)
  assert.equal(await store.setStatus('r1', 'bogus'), false)
  const exp = await store.export()
  assert.equal(exp.recipes.length, 1)
  assert.equal((await store.remove('r1')).removed, 1)
  assert.equal((await store.listAll()).length, 0)
})

test('M5: atomic write via tmp+rename, no partial file', async () => {
  const fs = makeFs()
  const store = createAppMemoryStore({ dir: '/fake', fs })
  await store.save(recipe())
  assert.equal(fs.files.has(path.join('/fake', 'recipes.json')), true)
  assert.equal(fs.files.has(path.join('/fake', 'recipes.json.tmp')), false)
})

test('M6: empty steps rejected', () => {
  assert.equal(normalizeRecipe(recipe({ steps: [] })), null)
})
