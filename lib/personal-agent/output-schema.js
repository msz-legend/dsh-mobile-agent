// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 最小 JSON Schema 校验（PRD M4-F7）：覆盖规则输出声明用到的子集。
 * 只做校验，不依赖任何第三方库；错误信息带路径，便于回填给模型修正。
 */

const typeOf = (value) => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

const matchesType = (type, value) => {
  switch (type) {
    case 'object':
      return typeOf(value) === 'object'
    case 'array':
      return typeOf(value) === 'array'
    case 'string':
      return typeOf(value) === 'string'
    case 'number':
      return typeOf(value) === 'number'
    case 'integer':
      return Number.isInteger(value)
    case 'boolean':
      return typeOf(value) === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/** 返回错误描述数组；空数组表示通过。 */
export const validateSchema = (schema, value, path = '$') => {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return [`${path}: invalid schema`]
  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf.map((branch) => validateSchema(branch, value, path))
    return branches.some((list) => list.length === 0) ? [] : [`${path}: does not match any oneOf branch`]
  }
  const errors = []
  if (schema.type !== undefined && !matchesType(schema.type, value)) {
    return [`${path}: expected ${schema.type}, got ${typeOf(value)}`]
  }
  if (schema.const !== undefined && !same(schema.const, value)) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`)
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => same(item, value))) {
    errors.push(`${path}: not in enum`)
  }
  if (typeof value === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) errors.push(`${path}: shorter than ${schema.minLength}`)
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) errors.push(`${path}: longer than ${schema.maxLength}`)
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    value.forEach((item, index) => errors.push(...validateSchema(schema.items, item, `${path}[${index}]`)))
  }
  if (typeOf(value) === 'object') {
    const properties = schema.properties !== null && typeof schema.properties === 'object' ? schema.properties : {}
    for (const key of Array.isArray(schema.required) ? schema.required : []) {
      if (!(key in value)) errors.push(`${path}: missing required ${key}`)
    }
    for (const [key, child] of Object.entries(properties)) {
      if (key in value) errors.push(...validateSchema(child, value[key], `${path}.${key}`))
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) errors.push(`${path}: unexpected ${key}`)
      }
    }
  }
  return errors
}
