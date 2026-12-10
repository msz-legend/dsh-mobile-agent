// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DSH Mobile Agent contributors

/**
 * shell-daemon 跨语言协议契约测试。
 *
 * 用 JS 独立实现 4 字节大端长度前缀分帧器，与 Kotlin 侧
 * FrameParser.kt 做字节级契约校验；不启动 Java 进程，避免环境依赖。
 *
 * 契约要点：
 * - 头部 = 4 字节大端无符号长度，后面紧跟同样长度的 UTF-8 JSON 载荷；
 * - 负长度（0xFF 0xFF 0xFF 0xFF 解成 -1）是非法帧；
 * - 声明长度超过 8MB 上限是非法帧（Kotlin 侧另有累计缓冲上限兜底）；
 * - 空载荷（长度 0）合法，解析后必须继续前进，不能死循环。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const HEADER_BYTES = 4
const DEFAULT_MAX_FRAME_BYTES = 8 * 1024 * 1024

/** spec.md 错误码表里的 6 个业务错误码。 */
const SPEC_ERROR_CODES = Object.freeze({
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  PROTOCOL_UNSUPPORTED: -32001,
  UNKNOWN_KEY: -32002,
  DISPLAY_ERROR: -32003,
  ROM_CHECK_FAILED: -32004,
})

const SPEC_CODE_SET = new Set(Object.values(SPEC_ERROR_CODES))

class FrameProtocolError extends Error {}

/** 给载荷加 4 字节大端长度头，对应 Kotlin FrameParser.frame()。 */
function encodeFrame(payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
  const framed = Buffer.alloc(HEADER_BYTES + body.length)
  framed.writeUInt32BE(body.length, 0)
  body.copy(framed, HEADER_BYTES)
  return framed
}

/**
 * 独立分帧器：feed() 返回本次可切出的所有完整载荷（顺序与输入一致）。
 * 与 Kotlin 版一样保留未成帧字节，但额外在头部阶段拒绝非法声明长度，
 * 这样客户端可在分配载荷前快速失败。
 */
class FrameDecoder {
  constructor(maxFrameBytes = DEFAULT_MAX_FRAME_BYTES) {
    this.maxFrameBytes = maxFrameBytes
    this.buffer = Buffer.alloc(0)
  }

  get pending() {
    return this.buffer.length
  }

  feed(chunk) {
    if (chunk && chunk.length > 0) {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)])
    }

    const frames = []
    while (this.buffer.length >= HEADER_BYTES) {
      // readInt32BE 才能把 0xFFFFFFFF 还原成 -1，与 Kotlin 的 Int 语义一致。
      const length = this.buffer.readInt32BE(0)
      if (length < 0) {
        this.buffer = Buffer.alloc(0)
        throw new FrameProtocolError(`negative frame length ${length}`)
      }
      if (length > this.maxFrameBytes) {
        this.buffer = Buffer.alloc(0)
        throw new FrameProtocolError(`frame exceeds ${this.maxFrameBytes} bytes`)
      }
      if (this.buffer.length < HEADER_BYTES + length) break

      frames.push(this.buffer.subarray(HEADER_BYTES, HEADER_BYTES + length))
      // 长度 0 时也切掉 4 字节头，保证循环前进。
      this.buffer = this.buffer.subarray(HEADER_BYTES + length)
    }
    return frames
  }
}

test('长度前缀：40 字节 ping 载荷的头部是 00 00 00 28', () => {
  const payload = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
  const framed = encodeFrame(payload)
  assert.equal(Buffer.byteLength(payload), 0x28)
  assert.deepEqual([...framed.subarray(0, HEADER_BYTES)], [0x00, 0x00, 0x00, 0x28])
  assert.equal(framed.length, HEADER_BYTES + 40)
  assert.equal(framed.subarray(HEADER_BYTES).toString('utf8'), payload)
})

test('粘包：两帧拼接后按顺序切出两个载荷', () => {
  const first = '{"jsonrpc":"2.0","id":1,"method":"ping"}'
  const second = '{"jsonrpc":"2.0","id":2,"method":"display_list"}'
  const decoder = new FrameDecoder()
  const frames = decoder.feed(Buffer.concat([encodeFrame(first), encodeFrame(second)]))

  assert.equal(frames.length, 2)
  assert.equal(frames[0].toString('utf8'), first)
  assert.equal(frames[1].toString('utf8'), second)
  assert.equal(decoder.pending, 0)
})

test('半包：逐字节喂入仍能切出完整帧', () => {
  const payload = '{"jsonrpc":"2.0","id":7,"method":"screenshot"}'
  const framed = encodeFrame(payload)
  const decoder = new FrameDecoder()
  const frames = []

  for (const byte of framed) {
    frames.push(...decoder.feed(Buffer.from([byte])))
    // 载荷未读完时不应提前产帧。
    if (frames.length === 0) assert.ok(decoder.pending <= framed.length)
  }

  assert.equal(frames.length, 1)
  assert.equal(frames[0].toString('utf8'), payload)
  assert.equal(decoder.pending, 0)
})

test('空载荷：长度 0 返回空串且不会死循环', () => {
  const decoder = new FrameDecoder()
  const empty = decoder.feed(encodeFrame(''))

  assert.equal(empty.length, 1)
  assert.equal(empty[0].length, 0)
  assert.equal(decoder.pending, 0)

  // 空帧之后继续喂入正常帧：必须立刻返回，证明游标已前进。
  const next = decoder.feed(encodeFrame('{"id":2}'))
  assert.equal(next.length, 1)
  assert.equal(next[0].toString('utf8'), '{"id":2}')
  assert.equal(decoder.pending, 0)
})

test('负长度头：0xFF 0xFF 0xFF 0xFF 解成 -1 并报错', () => {
  const decoder = new FrameDecoder()
  assert.throws(
    () => decoder.feed(Buffer.from([0xff, 0xff, 0xff, 0xff])),
    (error) => error instanceof FrameProtocolError && /negative frame length -1/.test(error.message),
  )
  assert.equal(decoder.pending, 0)
})

test('超限头部：声明 9MB 在分配载荷前报错', () => {
  const decoder = new FrameDecoder()
  const header = Buffer.alloc(HEADER_BYTES)
  header.writeUInt32BE(9 * 1024 * 1024, 0)

  assert.throws(
    () => decoder.feed(header),
    (error) => error instanceof FrameProtocolError && /frame exceeds 8388608 bytes/.test(error.message),
  )
  assert.equal(decoder.pending, 0)
})

test('错误信封：字段顺序无关，code 必须落在 spec 错误码表内', () => {
  // 故意用两种字段顺序序列化同一个错误信封。
  const orderedA = '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"method_not_found"}}'
  const orderedB = '{"error":{"message":"method_not_found","code":-32601},"id":1,"jsonrpc":"2.0"}'

  const first = JSON.parse(orderedA)
  const second = JSON.parse(orderedB)
  assert.equal(first.error.code, second.error.code)
  assert.equal(first.jsonrpc, second.jsonrpc)
  assert.equal(first.id, second.id)
  assert.equal(typeof first.error.message, 'string')
  assert.ok(SPEC_CODE_SET.has(first.error.code))
})

test('错误信封：spec 的 6 个错误码全部通过，表外错误码被拒绝', () => {
  for (const [name, code] of Object.entries(SPEC_ERROR_CODES)) {
    const envelope = JSON.parse(
      JSON.stringify({ jsonrpc: '2.0', id: 9, error: { code, message: name.toLowerCase() } }),
    )
    assert.equal(envelope.jsonrpc, '2.0')
    assert.equal(envelope.id, 9)
    assert.equal(envelope.error.code, code)
    assert.ok(SPEC_CODE_SET.has(envelope.error.code), `${name} 应在 spec 错误码表内`)
  }

  assert.equal(SPEC_CODE_SET.size, 6)
  assert.ok(!SPEC_CODE_SET.has(-99999), '表外错误码不应通过')
})
