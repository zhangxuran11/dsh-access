/**
 * RFC6455 帧实现的单元测试：accept 计算、服务端编码、客户端帧解析
 * （掩码、分片、ping/pong、close、协议错误、上限）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CLOSE_CODE,
  computeAcceptKey,
  encodeWsFrame,
  MAX_MESSAGE_BYTES,
  OPCODE,
  WsFrameParser,
  WsProtocolError,
} from '../lib/ws.js'
import { encodeClientFrame } from './helpers/ws-client.mjs'

test('Sec-WebSocket-Accept：RFC6455 §1.3 的示例向量', () => {
  assert.equal(
    computeAcceptKey('dGhlIHNhbXBsZSBub25jZQ=='),
    's3pPLMBiTxaQ9kYGzzhZRbK+xOo=',
  )
})

test('服务端编码：不掩码，7/16/64 位长度字段正确', () => {
  const empty = encodeWsFrame(OPCODE.BINARY, Buffer.alloc(0))
  assert.equal(empty[0], 0x82)
  assert.equal(empty[1], 0) // 无 mask 位
  assert.equal(empty.byteLength, 2)

  const small = encodeWsFrame(OPCODE.BINARY, Buffer.alloc(125, 0x61))
  assert.equal(small[1], 125)
  assert.equal(small.byteLength, 2 + 125)

  const medium = encodeWsFrame(OPCODE.BINARY, Buffer.alloc(126, 0x61))
  assert.equal(medium[1], 126)
  assert.equal(medium.readUInt16BE(2), 126)
  assert.equal(medium.byteLength, 4 + 126)

  const large = encodeWsFrame(OPCODE.BINARY, Buffer.alloc(70_000, 0x61))
  assert.equal(large[1], 127)
  assert.equal(Number(large.readBigUInt64BE(2)), 70_000)
  assert.equal(large.byteLength, 10 + 70_000)

  const fragmented = encodeWsFrame(OPCODE.BINARY, Buffer.from('x'), { fin: false })
  assert.equal(fragmented[0], 0x02, 'FIN=0 时首字节只保留 opcode')
})

test('解析掩码二进制帧，并支持跨 chunk 的半包', () => {
  const parser = new WsFrameParser()
  const frame = encodeClientFrame(OPCODE.BINARY, Buffer.from('hello 帧', 'utf8'))

  assert.deepEqual(parser.push(frame.subarray(0, 3)), [])
  assert.equal(parser.pendingBytes, 3)

  const events = parser.push(frame.subarray(3))
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'message')
  assert.equal(events[0].data.toString('utf8'), 'hello 帧')
  assert.equal(parser.pendingBytes, 0)
})

test('分片消息：binary(FIN=0) + continuation(FIN=1) 重组成一条消息', () => {
  const parser = new WsFrameParser()
  const first = encodeClientFrame(OPCODE.BINARY, Buffer.from('frag-'), { fin: false })
  const second = encodeClientFrame(OPCODE.CONTINUATION, Buffer.from('mented'), { fin: true })

  assert.deepEqual(parser.push(first), [])
  const events = parser.push(second)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'message')
  assert.equal(events[0].data.toString('utf8'), 'frag-mented')
})

test('分片之间可插入 ping，控制帧不打断分片状态', () => {
  const parser = new WsFrameParser()
  const first = encodeClientFrame(OPCODE.BINARY, Buffer.from('ab'), { fin: false })
  const ping = encodeClientFrame(OPCODE.PING, Buffer.from('p'))
  const last = encodeClientFrame(OPCODE.CONTINUATION, Buffer.from('cd'), { fin: true })

  assert.deepEqual(parser.push(Buffer.concat([first, ping])), [
    { type: 'ping', data: Buffer.from('p') },
  ])
  const events = parser.push(last)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.toString('utf8'), 'abcd')
})

test('close：带状态码与不带状态码都能解析', () => {
  const withCode = new WsFrameParser()
  const payload = Buffer.alloc(2 + 3)
  payload.writeUInt16BE(1000, 0)
  payload.write('bye', 2)
  assert.deepEqual(withCode.push(encodeClientFrame(OPCODE.CLOSE, payload)), [
    { type: 'close', code: 1000, reason: 'bye' },
  ])

  const empty = new WsFrameParser()
  assert.deepEqual(empty.push(encodeClientFrame(OPCODE.CLOSE, Buffer.alloc(0))), [
    { type: 'close', code: 1005, reason: '' },
  ])
})

test('协议错误：客户端帧未掩码 / RSV 非 0 都抛 1002', () => {
  const unmasked = Buffer.from([0x82, 0x03, 0x61, 0x62, 0x63])
  assert.throws(
    () => new WsFrameParser().push(unmasked),
    error => error instanceof WsProtocolError && error.closeCode === CLOSE_CODE.PROTOCOL_ERROR,
  )

  const masked = encodeClientFrame(OPCODE.BINARY, Buffer.from('x'))
  masked[0] |= 0x40 // RSV1
  assert.throws(
    () => new WsFrameParser().push(masked),
    error => error instanceof WsProtocolError && error.closeCode === CLOSE_CODE.PROTOCOL_ERROR,
  )
})

test('消息上限：声明长度超过 MAX_MESSAGE_BYTES 抛 1009', () => {
  const forged = Buffer.alloc(14)
  forged[0] = 0x82
  forged[1] = 0x80 | 127
  forged.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1), 2)
  forged.writeUInt32BE(0, 10)

  assert.throws(
    () => new WsFrameParser().push(forged),
    error => error instanceof WsProtocolError && error.closeCode === CLOSE_CODE.MESSAGE_TOO_BIG,
  )

  // 恰好 1 MiB payload + 9 字节 mux 头可以解析。
  const max = encodeClientFrame(OPCODE.BINARY, Buffer.alloc(MAX_MESSAGE_BYTES, 0x61))
  const events = new WsFrameParser().push(max)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.byteLength, MAX_MESSAGE_BYTES)
})
