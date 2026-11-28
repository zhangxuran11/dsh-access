/**
 * 帧编解码：与 contracts/v1/mux-mvp.md 一致。
 * 9 字节头：type(u8) | streamId(u32 BE) | length(u32 BE)。
 * hub 与 connector 各自持有一份等价实现（两个仓库不互相 import）。
 */

export const HEADER_BYTES = 9
export const MAX_PAYLOAD_BYTES = 1024 * 1024

export const FRAME = Object.freeze({
  HELLO: 0x01,
  HELLO_OK: 0x02,
  OPEN: 0x03,
  OPEN_OK: 0x04,
  DATA: 0x05,
  END: 0x07,
  CLOSE: 0x08,
  PING: 0x09,
  PONG: 0x0a,
})

function toPayloadBuffer(payload) {
  if (payload === undefined || payload === null) return Buffer.alloc(0)
  if (Buffer.isBuffer(payload)) return payload
  if (payload instanceof Uint8Array) return Buffer.from(payload)
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8')
  throw new TypeError('payload 必须是 Buffer、Uint8Array 或 string')
}

/** 编码一帧。payload 超过 1 MiB 时抛错。 */
export function encodeFrame(type, streamId = 0, payload = Buffer.alloc(0)) {
  if (!Number.isInteger(type) || type < 0 || type > 0xff) throw new RangeError(`非法帧类型: ${type}`)
  if (!Number.isInteger(streamId) || streamId < 0 || streamId > 0xffffffff) {
    throw new RangeError(`非法 streamId: ${streamId}`)
  }
  const body = toPayloadBuffer(payload)
  if (body.byteLength > MAX_PAYLOAD_BYTES) {
    const error = new RangeError(`帧 payload 超限: ${body.byteLength} > ${MAX_PAYLOAD_BYTES}`)
    error.code = 'ERR_FRAME_TOO_LARGE'
    throw error
  }
  const frame = Buffer.allocUnsafe(HEADER_BYTES + body.byteLength)
  frame.writeUInt8(type, 0)
  frame.writeUInt32BE(streamId, 1)
  frame.writeUInt32BE(body.byteLength, 5)
  body.copy(frame, HEADER_BYTES)
  return frame
}

/** 编码 JSON payload 的控制帧。 */
export function encodeJsonFrame(type, streamId, value) {
  return encodeFrame(type, streamId, Buffer.from(JSON.stringify(value), 'utf8'))
}

/** 增量解码器：处理 TCP 粘包与半包。 */
export class FrameDecoder {
  #buffer = Buffer.alloc(0)
  #failed = null

  /** 当前尚未组成完整帧的字节数。 */
  get pendingBytes() {
    return this.#buffer.byteLength
  }

  /**
   * 喂入一段数据，返回已完整的帧数组。
   * 帧头声明的长度超过 1 MiB 时抛错（调用方应关闭连接）。
   * @param {Buffer|Uint8Array} chunk
   * @returns {{type:number, streamId:number, payload:Buffer}[]}
   */
  push(chunk) {
    if (this.#failed) throw this.#failed
    if (!(chunk instanceof Uint8Array)) throw new TypeError('chunk 必须是 Buffer 或 Uint8Array')
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (input.byteLength === 0) return []
    this.#buffer = this.#buffer.byteLength === 0
      ? input
      : Buffer.concat([this.#buffer, input])

    const frames = []
    let offset = 0
    while (this.#buffer.byteLength - offset >= HEADER_BYTES) {
      const type = this.#buffer.readUInt8(offset)
      const streamId = this.#buffer.readUInt32BE(offset + 1)
      const length = this.#buffer.readUInt32BE(offset + 5)
      if (length > MAX_PAYLOAD_BYTES) {
        const error = new RangeError(`帧 payload 超限: ${length} > ${MAX_PAYLOAD_BYTES}`)
        error.code = 'ERR_FRAME_TOO_LARGE'
        this.#buffer = Buffer.alloc(0)
        this.#failed = error
        throw error
      }
      if (this.#buffer.byteLength - offset < HEADER_BYTES + length) break
      frames.push({
        type,
        streamId,
        payload: this.#buffer.subarray(offset + HEADER_BYTES, offset + HEADER_BYTES + length),
      })
      offset += HEADER_BYTES + length
    }
    if (offset > 0) this.#buffer = this.#buffer.subarray(offset)
    return frames
  }
}

/** 把 payload 解析为 JSON；解析失败返回 undefined。 */
export function parseJson(payload) {
  try {
    return JSON.parse(payload.toString('utf8'))
  } catch {
    return undefined
  }
}
