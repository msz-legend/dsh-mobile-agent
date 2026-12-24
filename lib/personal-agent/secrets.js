import { readFileSync, writeFileSync } from 'node:fs'
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

// 密钥引用（M7-F9 的可落地部分）：配置里只出现 `secret:NAME` 或 `env:NAME`，
// 真实值来自受保护的文件或进程环境，不进入规则 JSON、模型上下文与日志。

const REF_RE = /^(secret|env):([A-Za-z0-9_.-]{1,64})$/

export const parseSecretRef = (value) => {
  if (typeof value !== 'string') return null
  const match = REF_RE.exec(value)
  return match === null ? null : { scheme: match[1], name: match[2] }
}

export const createSecretResolver = ({ env = process.env, secrets = {} } = {}) => {
  const resolve = (value) => {
    const ref = parseSecretRef(value)
    if (ref === null) return value
    if (ref.scheme === 'env') {
      return typeof env[ref.name] === 'string' && env[ref.name] !== '' ? env[ref.name] : null
    }
    return typeof secrets[ref.name] === 'string' && secrets[ref.name] !== '' ? secrets[ref.name] : null
  }
  const has = (value) => parseSecretRef(value) !== null && resolve(value) !== null
  // 只暴露已配置的名称（不返回值），供健康面板判断密钥是否就绪。
  const configuredKeys = () => Object.keys(secrets).sort()
  return { resolve, has, configuredKeys }
}

// 只读加载密钥文件；文件缺失或损坏时返回空表，绝不把内容写进错误信息。
export const loadSecretsFile = (filePath) => {
  if (typeof filePath !== 'string' || filePath === '') return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const secrets = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') secrets[key] = value
    }
    return secrets
  } catch {
    return {}
  }
}

// ---- 加密凭据库（PRD M7-F9 的"加密库"形态）----
// 文件格式：{ vault: 'dsh-vault-v1', kdf: 'scrypt', salt, iv, tag, data }。
// 密钥 = scrypt(passphrase, salt, 32)；AES-256-GCM 认证加密，tag 校验失败即整体拒绝。
// 口令来自 DSH_PERSONAL_AGENT_SECRETS_PASSPHRASE 环境变量，不落盘；
// 没有口令时加密库整体跳过（fail-closed），明文密钥文件不受影响。
const VAULT_MAGIC = 'dsh-vault-v1'
const VAULT_SALT_BYTES = 16
const VAULT_IV_BYTES = 12

const deriveVaultKey = (passphrase, salt) => scryptSync(String(passphrase), salt, 32, { N: 16384, r: 8, p: 1 })

export const writeSecretsVault = (filePath, secrets, passphrase) => {
  if (typeof filePath !== 'string' || filePath === '') return { ok: false, error: 'invalid-vault-path' }
  if (typeof passphrase !== 'string' || passphrase === '') return { ok: false, error: 'missing-passphrase' }
  const entries = {}
  if (secrets !== null && typeof secrets === 'object' && !Array.isArray(secrets)) {
    for (const [key, value] of Object.entries(secrets)) {
      if (typeof value === 'string' && value !== '') entries[key] = value
    }
  }
  const salt = randomBytes(VAULT_SALT_BYTES)
  const iv = randomBytes(VAULT_IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', deriveVaultKey(passphrase, salt), iv)
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()])
  const payload = {
    vault: VAULT_MAGIC,
    kdf: 'scrypt',
    salt: salt.toString('hex'),
    iv: iv.toString('hex'),
    tag: cipher.getAuthTag().toString('hex'),
    data: encrypted.toString('base64'),
  }
  try {
    writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8')
    return { ok: true, keys: Object.keys(entries).sort() }
  } catch {
    return { ok: false, error: 'vault-write-failed' }
  }
}

// 只读加载加密库：缺失/损坏/口令不对/被篡改一律返回空表（fail-closed），
// 错误信息只带原因类别，不带任何密文与明文。
export const loadSecretsVault = (filePath, passphrase) => {
  if (typeof filePath !== 'string' || filePath === '') return { ok: false, secrets: {}, reason: 'no-vault' }
  if (typeof passphrase !== 'string' || passphrase === '') return { ok: false, secrets: {}, reason: 'missing-passphrase' }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed?.vault !== VAULT_MAGIC || parsed.kdf !== 'scrypt') {
      return { ok: false, secrets: {}, reason: 'unsupported-vault-format' }
    }
    const salt = Buffer.from(String(parsed.salt), 'hex')
    const iv = Buffer.from(String(parsed.iv), 'hex')
    const tag = Buffer.from(String(parsed.tag), 'hex')
    const data = Buffer.from(String(parsed.data), 'base64')
    if (salt.length !== VAULT_SALT_BYTES || iv.length !== VAULT_IV_BYTES || tag.length !== 16) {
      return { ok: false, secrets: {}, reason: 'invalid-vault-structure' }
    }
    const decipher = createDecipheriv('aes-256-gcm', deriveVaultKey(passphrase, salt), iv)
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
    const entries = JSON.parse(plain)
    if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
      return { ok: false, secrets: {}, reason: 'invalid-vault-content' }
    }
    const secrets = {}
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === 'string') secrets[key] = value
    }
    return { ok: true, secrets }
  } catch {
    return { ok: false, secrets: {}, reason: 'vault-unlock-failed' }
  }
}

// 合并加载：明文密钥文件为基础，加密库的键覆盖同名键（vault 优先）。
// 返回 { secrets, vault }，vault 为 { ok, reason? } 供健康面板显示。
export const loadSecrets = ({ file = null, vault = null, passphrase = null } = {}) => {
  const secrets = loadSecretsFile(file)
  let vaultStatus = { ok: true, loaded: false }
  if (typeof vault === 'string' && vault !== '') {
    const result = loadSecretsVault(vault, passphrase)
    if (result.ok) {
      Object.assign(secrets, result.secrets)
      vaultStatus = { ok: true, loaded: true }
    } else {
      vaultStatus = { ok: false, reason: result.reason }
    }
  }
  return { secrets, vault: vaultStatus }
}
