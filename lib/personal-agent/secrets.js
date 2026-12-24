import { readFileSync } from 'node:fs'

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
