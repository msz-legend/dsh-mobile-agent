import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretResolver, loadSecretsFile, parseSecretRef } from '../lib/personal-agent/secrets.js'

test('parseSecretRef：只接受 secret:/env: 前缀与受限名字', () => {
  assert.deepEqual(parseSecretRef('secret:webhook'), { scheme: 'secret', name: 'webhook' })
  assert.deepEqual(parseSecretRef('env:CALENDAR_TOKEN'), { scheme: 'env', name: 'CALENDAR_TOKEN' })
  assert.equal(parseSecretRef('plain-value'), null)
  assert.equal(parseSecretRef('secret:'), null)
  assert.equal(parseSecretRef('secret:has space'), null)
  assert.equal(parseSecretRef(null), null)
})

test('createSecretResolver：按引用取值，缺失返回 null，明文原样返回', () => {
  const resolver = createSecretResolver({ env: { TOKEN: 'env-value' }, secrets: { webhook: 'file-value' } })
  assert.equal(resolver.resolve('env:TOKEN'), 'env-value')
  assert.equal(resolver.resolve('secret:webhook'), 'file-value')
  assert.equal(resolver.resolve('secret:missing'), null)
  assert.equal(resolver.resolve('env:EMPTY'), null)
  assert.equal(resolver.resolve('plain'), 'plain')
  assert.equal(resolver.resolve(null), null)
  assert.equal(resolver.has('secret:webhook'), true)
  assert.equal(resolver.has('secret:missing'), false)
  assert.equal(resolver.has('plain'), false)
})

test('loadSecretsFile：只保留字符串值，缺失或损坏返回空表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-secrets-'))
  try {
    const file = join(dir, 'secrets.json')
    await writeFile(file, JSON.stringify({ a: 'one', b: 2, c: null }))
    assert.deepEqual(loadSecretsFile(file), { a: 'one' })
    assert.deepEqual(loadSecretsFile(join(dir, 'missing.json')), {})
    await writeFile(file, 'not json')
    assert.deepEqual(loadSecretsFile(file), {})
    await writeFile(file, JSON.stringify(['a']))
    assert.deepEqual(loadSecretsFile(file), {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createSecretResolver：非字符串的取值视为缺失', () => {
  const resolver = createSecretResolver({ env: { NUM: 5 }, secrets: { NUM: 5 } })
  assert.equal(resolver.resolve('env:NUM'), null)
  assert.equal(resolver.resolve('secret:NUM'), null)
  assert.equal(resolver.has('env:NUM'), false)
  assert.deepEqual(loadSecretsFile(null), {})
})
