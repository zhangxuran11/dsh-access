/**
 * 极简 RFC6455 服务端实现（零依赖），只服务 `/agent` 一条 WebSocket 通道。
 *
 * 它不实现浏览器侧的全部语义，只覆盖隧道需要的部分：
 * - 握手：校验 `Upgrade` / `Connection` / `Sec-WebSocket-Version: 13` /
 *   `Sec-WebSocket-Key`，算 `Sec-WebSocket-Accept`（SHA-1 + 固定 GUID）；
 * - 解析客户端帧：强制 masking、16/64 位长度、分片（continuation）、
 *   ping/pong、close；RSV 必须为 0；
 * - 二进制消息体上限：1 MiB mux payload + 9 字节 mux 头（见
 *   {@link MAX_MESSAGE_BYTES}）——一条二进制消息恰好装得下一个最大 mux 帧；
 * - 服务端发出的帧一律不掩码（RFC6455 §5.1），每条二进制消息只装一个 mux 帧。
 *
 * `WsConnection` 实现了 link.js 里的 `AgentLink` 接口（write/onData/onClose/
 * destroy/pause/resume…），因此 TunnelServer 对 TCP 与 WS 走同一条代码路径。
 */
import { createHash } from 'node:crypto'

import { HEADER_BYTES, MAX_PAYLOAD_BYTES } from './mux.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
/** `Sec-WebSocket-Key`：16 字节随机数的 base64。 */
const WS_KEY_PATTERN = /^[A-Za-z0-9+/]{22}==$/

export const OPCODE = Object.freeze({
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0x0a,
})

export const CLOSE_CODE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  UNSUPPORTED_DATA: 1003,
  INVALID_PAYLOAD: 1007,
  MESSAGE_TOO_BIG: 1009,
})

/**
 * 一条二进制消息的上限：最大 mux payload（1 MiB）+ 9 字节 mux 头。
 * 这样 `encodeFrame()` 能编出的最大帧也一定能装进一条消息。
 */
export const MAX_MESSAGE_BYTES = MAX_PAYLOAD_BYTES + HEADER_BYTES

/** WebSocket 层的协议错误；`closeCode` 用于回 close 帧。 */
export class WsProtocolError extends Error {
  constructor(message, closeCode = CLOSE_CODE.PROTOCOL_ERROR) {
    super(message)
    this.name = 'WsProtocolError'
    this.closeCode = closeCode
  }
}

/** 计算 `Sec-WebSocket-Accept`。 */
export function computeAcceptKey(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
}

/** 判断握手头里的 key 是否是合法的 16 字节 base64。 */
export function isValidWebSocketKey(key) {
  return typeof key === 'string' && WS_KEY_PATTERN.test(key.trim())
}

function toBuffer(payload) {
  if (Buffer.isBuffer(payload)) return payload
  if (payload instanceof Uint8Array) return Buffer.from(payload)
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8')
  return Buffer.alloc(0)
}

/** 按 UTF-8 字符边界截断，保证 close reason ≤ 123 字节（close 帧总长 ≤ 125）。 */
function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let bytes = Buffer.from(text, 'utf8').subarray(0, maxBytes)
  for (;;) {
    const decoded = bytes.toString('utf8')
    const reencoded = Buffer.from(decoded, 'utf8')
    if (reencoded.byteLength <= maxBytes) return decoded
    bytes = bytes.subarray(0, bytes.byteLength - 1)
    if (bytes.byteLength === 0) return ''
  }
}

/**
 * 编码一个服务端帧（不掩码）。
 * @param {number} opcode
 * @param {Buffer|Uint8Array|string} [payload]
 * @param {{fin?: boolean}} [options]
 */
export function encodeWsFrame(opcode, payload = Buffer.alloc(0), { fin = true } = {}) {
  const body = toBuffer(payload)
  const length = body.byteLength
  let header
  if (length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, length])
  } else if (length < 0x10000) {
    header = Buffer.allocUnsafe(4)
    header[0] = (fin ? 0x80 : 0x00) | opcode
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = (fin ? 0x80 : 0x00) | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, body], header.byteLength + length)
}

/** 解掩码：新分配 payload，避免改动调用方/内部缓冲区的原始字节。 */
function applyMask(source, mask) {
  const result = Buffer.allocUnsafe(source.byteLength)
  for (let i = 0; i < source.byteLength; i += 1) {
    result[i] = source[i] ^ mask[i & 3]
  }
  return result
}

/**
 * 增量 WebSocket 帧解析器：喂入 TCP 字节流，产出事件数组。
 *
 * 事件：
 * - `{ type: 'message', data: Buffer }` 完整二进制消息
 * - `{ type: 'text', data: Buffer }` 完整文本消息（连接层会以 1003 关闭）
 * - `{ type: 'ping' | 'pong', data: Buffer }`
 * - `{ type: 'close', code: number, reason: string }`
 *
 * 协议错误抛 {@link WsProtocolError}；调用方应回 close 并断链。
 */
export class WsFrameParser {
  #buffer = Buffer.alloc(0)
  /** 分片中的二进制/文本数据块。 */
  #fragments = []
  #fragmentBytes = 0
  #fragmentOpcode = 0
  #maxMessageBytes
  #requireMask
  #closed = false
  #failed = null

  constructor({ maxMessageBytes = MAX_MESSAGE_BYTES, requireMask = true } = {}) {
    this.#maxMessageBytes = maxMessageBytes
    this.#requireMask = requireMask
  }

  /** 当前尚未组成完整帧的字节数。 */
  get pendingBytes() {
    return this.#buffer.byteLength
  }

  /**
   * 喂入一段数据，返回本次能完整解析出的事件。
   * @param {Buffer|Uint8Array} chunk
   */
  push(chunk) {
    if (this.#failed) throw this.#failed
    if (this.#closed) return []
    if (chunk === undefined || chunk === null) return []
    const input = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (input.byteLength === 0) return []
    this.#buffer = this.#buffer.byteLength === 0
      ? input
      : Buffer.concat([this.#buffer, input])

    const events = []
    try {
      while (this.#parseOne(events)) {
        // 继续解析下一个帧
      }
    } catch (error) {
      this.#failed = error
      this.#buffer = Buffer.alloc(0)
      this.#fragments = []
      this.#fragmentBytes = 0
      throw error
    }
    return events
  }

  /** 解析一个帧；数据不够时返回 false。 */
  #parseOne(events) {
    if (this.#buffer.byteLength < 2) return false

    const first = this.#buffer[0]
    const second = this.#buffer[1]
    const fin = (first & 0x80) !== 0
    const rsv = first & 0x70
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    const length7 = second & 0x7f

    if (rsv !== 0) throw new WsProtocolError('RSV 位必须为 0（未协商扩展）')

    let headerBytes = 2
    let length = length7
    if (length7 === 126) headerBytes += 2
    else if (length7 === 127) headerBytes += 8
    if (masked) headerBytes += 4

    if (this.#buffer.byteLength < headerBytes) return false

    if (length7 === 126) {
      length = this.#buffer.readUInt16BE(2)
    } else if (length7 === 127) {
      const big = this.#buffer.readBigUInt64BE(2)
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new WsProtocolError('帧长度超出实现范围', CLOSE_CODE.MESSAGE_TOO_BIG)
      }
      length = Number(big)
    }

    if (masked !== this.#requireMask) {
      throw new WsProtocolError(
        this.#requireMask ? '客户端帧必须掩码' : '服务端帧不得掩码',
        CLOSE_CODE.PROTOCOL_ERROR,
      )
    }

    const isControl = opcode >= 0x8
    if (isControl) {
      if (!fin) throw new WsProtocolError('控制帧不得分片')
      if (length > 125) throw new WsProtocolError('控制帧 payload 不得超过 125 字节')
    } else if (length > this.#maxMessageBytes) {
      throw new WsProtocolError(
        `消息超限: ${length} > ${this.#maxMessageBytes}`,
        CLOSE_CODE.MESSAGE_TOO_BIG,
      )
    }

    const total = headerBytes + length
    if (this.#buffer.byteLength < total) return false

    const maskOffset = headerBytes - 4
    const payloadOffset = headerBytes
    const raw = this.#buffer.subarray(payloadOffset, payloadOffset + length)
    const payload = masked
      ? applyMask(raw, this.#buffer.subarray(maskOffset, maskOffset + 4))
      : Buffer.from(raw)
    this.#buffer = this.#buffer.subarray(total)

    if (isControl) {
      this.#onControlFrame(opcode, payload, events)
      return true
    }

    if (opcode === OPCODE.CONTINUATION) {
      if (this.#fragmentOpcode === 0) {
        throw new WsProtocolError('没有可续接的分片消息')
      }
      this.#fragmentBytes += payload.byteLength
      if (this.#fragmentBytes > this.#maxMessageBytes) {
        throw new WsProtocolError(
          `分片消息超限: ${this.#fragmentBytes} > ${this.#maxMessageBytes}`,
          CLOSE_CODE.MESSAGE_TOO_BIG,
        )
      }
      this.#fragments.push(payload)
      if (!fin) return true
      const data = Buffer.concat(this.#fragments, this.#fragmentBytes)
      const messageOpcode = this.#fragmentOpcode
      this.#fragments = []
      this.#fragmentBytes = 0
      this.#fragmentOpcode = 0
      events.push({
        type: messageOpcode === OPCODE.TEXT ? 'text' : 'message',
        data,
      })
      return true
    }

    if (opcode !== OPCODE.BINARY && opcode !== OPCODE.TEXT) {
      throw new WsProtocolError(`未知 opcode 0x${opcode.toString(16)}`)
    }
    if (this.#fragmentOpcode !== 0) {
      throw new WsProtocolError('上一条分片消息尚未结束')
    }

    if (fin) {
      events.push({ type: opcode === OPCODE.TEXT ? 'text' : 'message', data: payload })
      return true
    }
    this.#fragmentOpcode = opcode
    this.#fragments = [payload]
    this.#fragmentBytes = payload.byteLength
    return true
  }

  #onControlFrame(opcode, payload, events) {
    switch (opcode) {
      case OPCODE.PING:
        events.push({ type: 'ping', data: payload })
        return
      case OPCODE.PONG:
        events.push({ type: 'pong', data: payload })
        return
      case OPCODE.CLOSE: {
        if (payload.byteLength === 1) {
          throw new WsProtocolError('close 帧 payload 长度不能为 1', CLOSE_CODE.PROTOCOL_ERROR)
        }
        let code = 1005
        let reason = ''
        if (payload.byteLength >= 2) {
          code = payload.readUInt16BE(0)
          reason = payload.subarray(2).toString('utf8')
        }
        this.#closed = true
        events.push({ type: 'close', code, reason })
        return
      }
      default:
        throw new WsProtocolError(`未知控制帧 opcode 0x${opcode.toString(16)}`)
    }
  }
}

/**
 * 一条已握手的 WebSocket agent 连接；实现 link.js 的 AgentLink 接口。
 *
 * `write(buffer)` 把 buffer 作为**一条二进制消息**发出去（tunnel 每次只传一个
 * mux 帧），因此不需要在隧道层做 WS 分帧。
 */
export class WsConnection {
  #socket
  #parser
  #dataListeners = new Set()
  #closeListeners = new Set()
  #errorListeners = new Set()
  /** 监听器尚未挂上时先缓存消息，避免丢掉 head / 首包。 */
  #inbox = []
  #closed = false
  #closeEmitted = false
  #ended = false
  #closeSent = false
  #log

  /**
   * @param {import('node:net').Socket} socket 已完成 101 握手的原始 socket
   * @param {{head?: Buffer, maxMessageBytes?: number, log?: (message: string) => void}} [options]
   */
  constructor(socket, { head, maxMessageBytes = MAX_MESSAGE_BYTES, log } = {}) {
    this.#socket = socket
    this.#log = typeof log === 'function' ? log : null
    this.#parser = new WsFrameParser({ maxMessageBytes })

    socket.setNoDelay?.(true)
    socket.setKeepAlive?.(true, 30_000)
    socket.on('data', chunk => this.#onData(chunk))
    // next 的 upgrade socket 可能允许半开（对端 FIN 后本端仍可写）。对隧道来说
    // 一条没有 close 帧的 FIN 就是异常断开：主动销毁，触发与 socket 'close'
    // 等价的清理（host 下线、流全部 CLOSE）。
    socket.on('end', () => this.destroy())
    socket.on('error', error => this.#emitError(error))
    socket.on('close', () => {
      this.#closed = true
      this.#emitClose()
    })

    // 握手响应之后紧跟的帧（Node 放进 upgrade 回调的 head）：等监听器挂好再喂。
    if (head?.byteLength) queueMicrotask(() => this.#onData(head))
  }

  get destroyed() {
    return this.#closed || this.#socket.destroyed
  }

  get writable() {
    return !this.#closed && !this.#ended && !this.#socket.destroyed && this.#socket.writable
  }

  /** 发送一个 mux 帧（一条二进制消息）；返回是否写入成功。 */
  write(buffer) {
    if (!this.writable) return false
    return this.#writeFrame(OPCODE.BINARY, buffer)
  }

  onData(listener) {
    this.#dataListeners.add(listener)
    if (this.#inbox.length > 0) {
      const pending = this.#inbox
      this.#inbox = []
      for (const chunk of pending) listener(chunk)
    }
    return () => this.#dataListeners.delete(listener)
  }

  onClose(listener) {
    if (this.#closeEmitted) {
      queueMicrotask(listener)
      return () => {}
    }
    this.#closeListeners.add(listener)
    return () => this.#closeListeners.delete(listener)
  }

  onError(listener) {
    this.#errorListeners.add(listener)
    return () => this.#errorListeners.delete(listener)
  }

  pause() {
    this.#socket.pause()
  }

  resume() {
    this.#socket.resume()
  }

  setNoDelay(value) {
    this.#socket.setNoDelay?.(value)
  }

  setKeepAlive(enable, ms) {
    this.#socket.setKeepAlive?.(enable, ms)
  }

  /** 可选地先写最后一帧，再回 close 帧并关闭 TCP。 */
  end(buffer) {
    if (this.#ended) return
    if (buffer?.byteLength) this.write(buffer)
    this.#ended = true
    this.close(CLOSE_CODE.NORMAL, '')
    try {
      this.#socket.end()
    } catch {
      this.destroy()
    }
  }

  /** 发送 close 帧（只发一次）。 */
  close(code = CLOSE_CODE.NORMAL, reason = '') {
    if (this.#closeSent || this.#closed) return
    this.#closeSent = true
    // RFC6455 §7.4.1：1005/1006/1015 是保留值，绝不能被写进 close 帧。
    // 对端发来「无状态码」的 close 时（1005），只能回一个同样不带状态码的 close。
    const numeric = Number(code)
    const hasStatus = Number.isInteger(numeric) && numeric >= 1000 && numeric <= 4999
      && numeric !== 1005 && numeric !== 1006 && numeric !== 1015
    if (!hasStatus) {
      this.#writeFrame(OPCODE.CLOSE, Buffer.alloc(0))
      return
    }
    const text = truncateUtf8(typeof reason === 'string' ? reason : String(reason ?? ''), 123)
    const payload = Buffer.allocUnsafe(2 + Buffer.byteLength(text))
    payload.writeUInt16BE(numeric, 0)
    payload.write(text, 2)
    this.#writeFrame(OPCODE.CLOSE, payload)
  }

  destroy() {
    this.#closed = true
    this.#socket.destroy()
  }

  #writeFrame(opcode, payload) {
    const socket = this.#socket
    if (socket.destroyed || socket.writableEnded || !socket.writable) return false
    try {
      // 返回「写入是否成功」，不暴露 socket.write 的背压假值：上层把 false
      // 当成连接不可用，背压靠底层缓冲 + pause/resume。
      socket.write(encodeWsFrame(opcode, payload))
      return true
    } catch {
      return false
    }
  }

  #onData(chunk) {
    if (this.#closed) return
    let events
    try {
      events = this.#parser.push(chunk)
    } catch (error) {
      const closeCode = error instanceof WsProtocolError ? error.closeCode : CLOSE_CODE.PROTOCOL_ERROR
      this.#log?.(`[ws] 帧解析失败: ${error.message}`)
      this.#fail(closeCode, error.message)
      return
    }

    for (const event of events) {
      if (this.#closed) break
      switch (event.type) {
        case 'message':
          this.#dispatch(event.data)
          break
        case 'text':
          // 隧道协议只用二进制消息；文本消息直接拒绝。
          this.#fail(CLOSE_CODE.UNSUPPORTED_DATA, '只接受二进制消息')
          return
        case 'ping':
          this.#writeFrame(OPCODE.PONG, event.data)
          break
        case 'pong':
          break
        case 'close':
          this.close(event.code, event.reason)
          try {
            this.#socket.end()
          } catch {
            this.destroy()
          }
          {
            const timer = setTimeout(() => this.destroy(), 1_000)
            timer.unref?.()
          }
          return
        default:
          break
      }
    }
  }

  /** 协议失败：回 close 帧、半关闭读端，1s 内等对端 FIN，再兜底销毁。 */
  #fail(code, reason) {
    this.close(code, reason)
    try {
      this.#socket.end()
    } catch {
      this.destroy()
      return
    }
    const timer = setTimeout(() => this.destroy(), 1_000)
    timer.unref?.()
  }

  #dispatch(chunk) {
    if (this.#dataListeners.size === 0) {
      this.#inbox.push(chunk)
      return
    }
    for (const listener of this.#dataListeners) {
      try {
        listener(chunk)
      } catch (error) {
        this.#log?.(`[ws] 数据处理失败: ${error.message}`)
        this.destroy()
        return
      }
    }
  }

  #emitClose() {
    if (this.#closeEmitted) return
    this.#closeEmitted = true
    for (const listener of this.#closeListeners) {
      try {
        listener()
      } catch (error) {
        this.#log?.(`[ws] close 回调失败: ${error.message}`)
      }
    }
  }

  #emitError(error) {
    if (this.#errorListeners.size === 0) {
      this.#log?.(`[ws] 连接错误: ${error?.message ?? error}`)
      return
    }
    for (const listener of this.#errorListeners) {
      try {
        listener(error)
      } catch {
        // 忽略监听器自身的异常
      }
    }
  }
}
