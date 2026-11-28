import assert from 'node:assert/strict'
import test from 'node:test'

import {
  encodeFrame,
  encodeJsonFrame,
  FrameDecoder,
  FRAME,
  MAX_PAYLOAD_BYTES,
  parseJson,
} from '../lib/mux.js'

test('帧往返：字段与 payload 保持不变', () => {
  const decoder = new FrameDecoder()

  const hello = encodeJsonFrame(FRAME.HELLO, 0, { token: 't', hostId: 'h1' })
  const data = encodeFrame(FRAME.DATA, 42, Buffer.from('hello 帧', 'utf8'))

  const helloFrames = decoder.push(hello)
  assert.equal(helloFrames.length, 1)
  assert.equal(helloFrames[0].type, FRAME.HELLO)
  assert.equal(helloFrames[0].streamId, 0)
  assert.deepEqual(parseJson(helloFrames[0].payload), { token: 't', hostId: 'h1' })

  const dataFrames = decoder.push(data)
  assert.equal(dataFrames.length, 1)
  assert.equal(dataFrames[0].type, FRAME.DATA)
  assert.equal(dataFrames[0].streamId, 42)
  assert.equal(dataFrames[0].payload.toString('utf8'), 'hello 帧')
  assert.equal(decoder.pendingBytes, 0)
})

test('粘包：两个帧一次 write，解码器返回两帧', () => {
  const decoder = new FrameDecoder()
  const chunk = Buffer.concat([
    encodeFrame(FRAME.OPEN, 1, Buffer.from('a')),
    encodeJsonFrame(FRAME.END, 2, { ok: true }),
  ])

  const frames = decoder.push(chunk)
  assert.equal(frames.length, 2)
  assert.deepEqual(frames.map(frame => frame.type), [FRAME.OPEN, FRAME.END])
  assert.deepEqual(frames.map(frame => frame.streamId), [1, 2])
  assert.equal(frames[0].payload.toString('utf8'), 'a')
  assert.deepEqual(parseJson(frames[1].payload), { ok: true })
  assert.equal(decoder.pendingBytes, 0)
})

test('半包：帧分两次 write，第二次才返回完整帧', () => {
  const decoder = new FrameDecoder()
  const frame = encodeFrame(FRAME.DATA, 7, Buffer.from('split payload', 'utf8'))

  const first = decoder.push(frame.subarray(0, 4))
  assert.deepEqual(first, [])
  assert.equal(decoder.pendingBytes, 4)

  const second = decoder.push(frame.subarray(4))
  assert.equal(second.length, 1)
  assert.equal(second[0].streamId, 7)
  assert.equal(second[0].payload.toString('utf8'), 'split payload')
  assert.equal(decoder.pendingBytes, 0)
})

test('半包：帧头与 payload 分三次到达', () => {
  const decoder = new FrameDecoder()
  const frame = encodeFrame(FRAME.CLOSE, 9, Buffer.from('{"reason":"bye"}', 'utf8'))

  assert.deepEqual(decoder.push(frame.subarray(0, 2)), [])
  assert.deepEqual(decoder.push(frame.subarray(2, 12)), [])
  const frames = decoder.push(frame.subarray(12))
  assert.equal(frames.length, 1)
  assert.equal(frames[0].type, FRAME.CLOSE)
  assert.equal(frames[0].payload.toString('utf8'), '{"reason":"bye"}')
})

test('超长 payload：编码抛错，解码器也拒绝伪造的长度', () => {
  assert.throws(
    () => encodeFrame(FRAME.DATA, 1, Buffer.alloc(MAX_PAYLOAD_BYTES + 1)),
    /超限/,
  )

  const forged = Buffer.alloc(9)
  forged.writeUInt8(FRAME.DATA, 0)
  forged.writeUInt32BE(1, 1)
  forged.writeUInt32BE(MAX_PAYLOAD_BYTES + 1, 5)
  assert.throws(() => new FrameDecoder().push(forged), /超限/)
})

test('payload 上限边界：恰好 1 MiB 可编码/解码', () => {
  const payload = Buffer.alloc(MAX_PAYLOAD_BYTES, 0x61)
  const frame = encodeFrame(FRAME.DATA, 3, payload)
  const frames = new FrameDecoder().push(frame)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].payload.byteLength, MAX_PAYLOAD_BYTES)
  assert.equal(frames[0].payload[0], 0x61)
})
