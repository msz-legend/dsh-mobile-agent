/**
 * 共享 HTTP 解析原语（P0-2/P1-1：三份漂移副本的单一实现）。
 *
 * - parseCookies: 容错解析 Cookie 头；decodeURIComponent 失败回退原始串，
 *   绝不抛异常（远程匿名请求可触发，抛出即 uncaughtException 崩溃网关）。
 * - readBody: 收集请求体；超过 limit 后继续收但不入缓存（与既有语义一致），
 *   结束时若超限直接 destroy 连接，防止畸形大包悬挂。
 */

/** 安全 decode：非法百分号序列回退原值。 */
const safeDecodeURIComponent = (value) => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

const parseCookies = (header) => {
  const out = {}
  if (typeof header !== 'string') return out
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (key !== '') out[key] = safeDecodeURIComponent(value)
  }
  return out
}

/**
 * 收集请求体。超限：不再缓存后续 chunk，end 后销毁连接（不 resolve 数据）。
 * 返回 '' 表示无正文/出错/超限断连。
 */
const readBody = (req, limit = 64 * 1024) =>
  new Promise((resolve) => {
    const chunks = []
    let size = 0
    let destroyed = false
    req.on('data', (chunk) => {
      if (destroyed) return
      size += chunk.length
      if (size <= limit) {
        chunks.push(chunk)
        return
      }
      // 超限：断连防悬挂（报告 P2：readBody 超限不断连可悬挂）
      destroyed = true
      chunks.length = 0
      req.destroy()
      resolve('')
    })
    req.on('end', () => {
      if (destroyed) return
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', () => {
      if (destroyed) return
      resolve('')
    })
  })

/** 宽容解析 JSON 请求体：对象返回之，其余回退表单解析，绝不抛。 */
const readJsonBody = async (req, limit) => {
  const text = await readBody(req, limit)
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return Object.fromEntries(new URLSearchParams(text))
  }
}

/** 安全 JSON.parse：失败回退 {}。用于裸 JSON.parse 点位。 */
const safeJsonParse = (text, fallback = {}) => {
  try {
    const parsed = JSON.parse(text)
    return parsed
  } catch {
    return fallback
  }
}

export { parseCookies, readBody, readJsonBody, safeJsonParse, safeDecodeURIComponent }