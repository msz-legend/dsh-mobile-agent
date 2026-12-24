import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecretResolver, loadSecretsFile, parseSecretRef, writeSecretsVault, loadSecretsVault, loadSecrets } from '../lib/personal-agent/secrets.js'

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

test('writeSecretsVault/loadSecretsVault：加密往返，只保留字符串值', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vault-'))
  try {
    const vault = join(dir, 'secrets.vault.json')
    const written = writeSecretsVault(vault, { webhook: 's3cret', num: 42, empty: '' }, 'pass-phrase')
    assert.equal(written.ok, true)
    assert.deepEqual(written.keys, ['webhook'])
    const loaded = loadSecretsVault(vault, 'pass-phrase')
    assert.equal(loaded.ok, true)
    assert.deepEqual(loaded.secrets, { webhook: 's3cret' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadSecretsVault：口令错误与密文篡改都 fail-closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vault-'))
  try {
    const vault = join(dir, 'secrets.vault.json')
    writeSecretsVault(vault, { webhook: 's3cret' }, 'right-pass')
    const wrong = loadSecretsVault(vault, 'wrong-pass')
    assert.equal(wrong.ok, false)
    assert.equal(wrong.secrets && Object.keys(wrong.secrets).length, 0)
    // 篡改密文一个比特，GCM 校验失败
    const payload = JSON.parse(await readFile(vault, 'utf8'))
    const data = Buffer.from(payload.data, 'base64')
    data[0] ^= 0x01
    await writeFile(vault, JSON.stringify({ ...payload, data: data.toString('base64') }))
    const tampered = loadSecretsVault(vault, 'right-pass')
    assert.equal(tampered.ok, false)
    assert.equal(tampered.reason, 'vault-unlock-failed')
    assert.equal(loadSecretsVault(vault, '').reason, 'missing-passphrase')
    assert.equal(loadSecretsVault(null, 'x').reason, 'no-vault')
    await writeFile(vault, 'not json')
    // 解析失败归入同一 fail-closed 类别，不区分损坏形态
    assert.equal(loadSecretsVault(vault, 'right-pass').reason, 'vault-unlock-failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('loadSecrets：vault 键覆盖明文文件同名键，vault 不可用时明文兜底', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-vault-'))
  try {
    const plainFile = join(dir, 'secrets.json')
    const vault = join(dir, 'secrets.vault.json')
    await writeFile(plainFile, JSON.stringify({ webhook: 'plain', calendar: 'cal-token' }))
    writeSecretsVault(vault, { webhook: 'from-vault' }, 'pass')
    const merged = loadSecrets({ file: plainFile, vault, passphrase: 'pass' })
    assert.deepEqual(merged.secrets, { webhook: 'from-vault', calendar: 'cal-token' })
    assert.deepEqual(merged.vault, { ok: true, loaded: true })
    // vault 缺失：明文仍可用，但 vault 状态 fail-closed 暴露原因
    const fallback = loadSecrets({ file: plainFile, vault: join(dir, 'missing.vault.json'), passphrase: 'pass' })
    assert.deepEqual(fallback.secrets, { webhook: 'plain', calendar: 'cal-token' })
    assert.deepEqual(fallback.vault, { ok: false, reason: 'vault-unlock-failed' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
