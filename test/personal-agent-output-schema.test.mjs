// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * 最小 JSON Schema 校验：覆盖 PRD M4-F7 用到的子集。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { validateSchema } from '../lib/personal-agent/output-schema.js'

test('validateSchema：类型、必填、枚举、数组、oneOf 与多余字段', () => {
  const schema = {
    type: 'object',
    required: ['name', 'score'],
    properties: {
      name: { type: 'string', minLength: 2 },
      score: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } },
    },
    additionalProperties: false,
  }
  assert.deepEqual(validateSchema(schema, { name: 'ok', score: 3, tags: ['a'] }), [])
  const errors = validateSchema(schema, { name: 'x', score: 2.5, tags: ['c'], extra: 1 })
  assert.equal(errors.length, 4, errors.join('\n'))
  assert.equal(validateSchema({ type: 'number' }, 'x')[0].includes('expected number'), true)
  assert.deepEqual(validateSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, 1), [])
  assert.equal(validateSchema({ oneOf: [{ type: 'string' }, { type: 'number' }] }, true).length, 1)
  assert.equal(validateSchema({ const: 'a' }, 'b').length, 1)
  assert.deepEqual(validateSchema({ type: 'boolean' }, true), [])
  assert.equal(validateSchema({ type: 'boolean' }, 1).length, 1)
  assert.deepEqual(validateSchema({ type: 'null' }, null), [])
  assert.equal(validateSchema({ type: 'null' }, 0).length, 1)
  // 未知类型不做限制，避免误杀模型输出。
  assert.deepEqual(validateSchema({ type: 'unknown-type' }, { any: 1 }), [])
  assert.equal(validateSchema(null, 1)[0].includes('invalid schema'), true)
})

test('validateSchema：长度、整数、数组、枚举与畸形 schema 字段', () => {
  assert.equal(validateSchema({ type: 'string', minLength: 3 }, 'ab').length, 1)
  assert.equal(validateSchema({ type: 'string', maxLength: 1 }, 'ab').length, 1)
  assert.deepEqual(validateSchema({ type: 'integer' }, 2), [])
  assert.equal(validateSchema({ type: 'integer' }, 2.5).length, 1)
  assert.deepEqual(validateSchema({ type: 'array', items: { type: 'string' } }, ['a']), [])
  assert.equal(validateSchema({ type: 'array', items: { type: 'string' } }, ['a', 1]).length, 1)
  assert.deepEqual(validateSchema({ type: 'object' }, {}), [])
  assert.equal(validateSchema({ enum: ['a', 'b'] }, 'c').length, 1)
  // 畸形字段按缺省处理，而不是崩溃。
  assert.deepEqual(validateSchema({ type: 'object', properties: [], required: 'name' }, { other: 1 }), [])
})
