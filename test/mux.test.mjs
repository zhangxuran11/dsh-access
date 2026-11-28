import test from 'node:test'
import assert from 'node:assert/strict'

import { encodeFrame, FrameDecoder, FRAME, MAX_PAYLOAD_BYTES } from '../lib/mux.js'

test('往返编解码保留 type/streamId/payload', () => {
  const frame = encodeFrame(FRAME.DATA, 42, Buffer.from('hello'))
  const decoded = new FrameDecoder().push(frame)
  assert.equal(decoded.length, 1)
  assert.equal(decoded[0].type, FRAME.DATA)
  assert.equal(decoded[0].streamId, 42)
  assert.equal(decoded[0].payload.toString(), 'hello')
})

test('一次喂入多帧（粘包）能全部解出', () => {
  const a = encodeFrame(FRAME.OPEN, 1, Buffer.from('{}'))
  const b = encodeFrame(FRAME.DATA, 1, Buffer.from('body'))
  const decoded = new FrameDecoder().push(Buffer.concat([a, b]))
  assert.equal(decoded.length, 2)
  assert.equal(decoded[1].payload.toString(), 'body')
})

test('半包分两次喂入才产出帧', () => {
  const frame = encodeFrame(FRAME.DATA, 7, Buffer.from('abcdef'))
  const decoder = new FrameDecoder()
  assert.equal(decoder.push(frame.subarray(0, 5)).length, 0)
  const decoded = decoder.push(frame.subarray(5))
  assert.equal(decoded.length, 1)
  assert.equal(decoded[0].payload.toString(), 'abcdef')
})

test('空 payload 的控制帧可解码', () => {
  const decoded = new FrameDecoder().push(encodeFrame(FRAME.END, 3))
  assert.equal(decoded[0].type, FRAME.END)
  assert.equal(decoded[0].payload.byteLength, 0)
})

test('超过上限的 payload 编码时抛错', () => {
  assert.throws(() => encodeFrame(FRAME.DATA, 1, Buffer.alloc(MAX_PAYLOAD_BYTES + 1)), /帧过大/)
})

test('声明长度超过上限的帧在解码时被拒绝', () => {
  const header = Buffer.alloc(9)
  header.writeUInt8(FRAME.DATA, 0)
  header.writeUInt32BE(1, 1)
  header.writeUInt32BE(MAX_PAYLOAD_BYTES + 1, 5)
  assert.throws(() => new FrameDecoder().push(header), /超限/)
})
