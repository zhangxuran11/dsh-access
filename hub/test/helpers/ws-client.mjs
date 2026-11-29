/**
 * 测试用的极小 WebSocket 客户端（原始 TCP/TLS + 自己拼帧），
 * 用来验证 hub 的 `/agent` 服务端实现：握手、掩码、分片、ping/pong、close。
 *
 * 只依赖 hub 自己的 mux/ws 模块，不引入任何第三方库。
 */
import { createHash, randomBytes } from 'node:crypto'
import { connect as netConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

import { encodeFrame, FrameDecoder } from '../../lib/mux.js'
import { MAX_MESSAGE_BYTES, OPCODE } from '../../lib/ws.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export { MAX_MESSAGE_BYTES, OPCODE }

/** 生成一条客户端帧（默认掩码）。 */
export function encodeClientFrame(opcode, payload = Buffer.alloc(0), { fin = true, mask } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const key = mask ?? randomBytes(4)
  const length = body.byteLength
  let header
  if (length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, 0x80 | length])
  } else if (length < 0x10000) {
    header = Buffer.alloc(4)
    header[0] = (fin ? 0x80 : 0x00) | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = (fin ? 0x80 : 0x00) | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  const masked = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i += 1) masked[i] = body[i] ^ key[i & 3]
  return Buffer.concat([header, key, masked])
}

/** 只解析服务端帧（服务端不掩码，且只发单帧消息）。 */
class ServerFrameDecoder {
  #buffer = Buffer.alloc(0)

  push(chunk) {
    this.#buffer = this.#buffer.byteLength === 0 ? chunk : Buffer.concat([this.#buffer, chunk])
    const frames = []
    for (;;) {
      if (this.#buffer.byteLength < 2) break
      const first = this.#buffer[0]
      const second = this.#buffer[1]
      if ((second & 0x80) !== 0) throw new Error('服务端帧不应掩码')
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      let headerBytes = 2
      let length = second & 0x7f
      if (length === 126) {
        headerBytes += 2
        if (this.#buffer.byteLength < headerBytes) break
        length = this.#buffer.readUInt16BE(2)
      } else if (length === 127) {
        headerBytes += 8
        if (this.#buffer.byteLength < headerBytes) break
        length = Number(this.#buffer.readBigUInt64BE(2))
      }
      if (this.#buffer.byteLength < headerBytes + length) break
      frames.push({
        fin,
        opcode,
        payload: Buffer.from(this.#buffer.subarray(headerBytes, headerBytes + length)),
      })
      this.#buffer = this.#buffer.subarray(headerBytes + length)
    }
    return frames
  }
}

function parseHead(buffer) {
  const text = buffer.toString('latin1')
  const end = text.indexOf('\r\n\r\n')
  if (end < 0) return null
  const lines = text.slice(0, end).split('\r\n')
  const status = Number(lines[0]?.split(' ')[1])
  const headers = {}
  for (const line of lines.slice(1)) {
    const index = line.indexOf(':')
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
  }
  return { status, headers, rest: buffer.subarray(end + 4) }
}

export class WsClient {
  #socket
  #decoder = new ServerFrameDecoder()
  #frames = []
  #waiters = []
  #closed = false
  #error = null
  #closedPromise

  constructor(socket, { accept } = {}) {
    this.#socket = socket
    this.accept = accept
    this.#closedPromise = new Promise(resolve => socket.once('close', resolve))
    socket.on('data', chunk => this.feed(chunk))
    socket.on('error', error => this.#fail(error))
    socket.on('close', () => {
      this.#closed = true
      this.#fail(new Error('连接已关闭'))
    })
  }

  get closed() {
    return this.#closed
  }

  feed(chunk) {
    let frames
    try {
      frames = this.#decoder.push(chunk)
    } catch (error) {
      this.#fail(error)
      this.#socket.destroy()
      return
    }
    for (const frame of frames) {
      const waiter = this.#waiters.shift()
      if (waiter) {
        clearTimeout(waiter.timer)
        waiter.resolve(frame)
      } else {
        this.#frames.push(frame)
      }
    }
  }

  #fail(error) {
    if (!this.#error) this.#error = error
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift()
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  /** 发送一条原始客户端帧。 */
  sendFrame(opcode, payload, options) {
    this.#socket.write(encodeClientFrame(opcode, payload, options))
  }

  /** 直接写原始字节（用于构造非法帧）。 */
  sendRaw(buffer) {
    this.#socket.write(buffer)
  }

  /** 发送一条二进制消息（测试里一般只装一个 mux 帧）。 */
  sendBinary(payload) {
    this.sendFrame(OPCODE.BINARY, payload)
  }

  /** 发送一个 mux 帧（一条二进制消息）。 */
  sendMuxFrame(type, streamId, payload) {
    this.sendBinary(encodeFrame(type, streamId, payload))
  }

  sendJsonFrame(type, streamId, value) {
    this.sendMuxFrame(type, streamId, Buffer.from(JSON.stringify(value), 'utf8'))
  }

  sendPing(payload = Buffer.alloc(0)) {
    this.sendFrame(OPCODE.PING, payload)
  }

  /** 发送 close 帧；code 传 null 表示不带状态码（对应 RFC 的 1005）。 */
  sendClose(code = 1000, reason = '') {
    if (code === null || code === undefined) {
      this.sendFrame(OPCODE.CLOSE, Buffer.alloc(0))
      return
    }
    const text = Buffer.from(reason, 'utf8')
    const payload = Buffer.alloc(2 + text.byteLength)
    payload.writeUInt16BE(code, 0)
    text.copy(payload, 2)
    this.sendFrame(OPCODE.CLOSE, payload)
  }

  /** 等待下一个服务端帧（含控制帧）。 */
  nextFrame(timeoutMs = 2_000) {
    if (this.#frames.length > 0) return Promise.resolve(this.#frames.shift())
    if (this.#error) return Promise.reject(this.#error)
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#waiters.indexOf(waiter)
          if (index >= 0) this.#waiters.splice(index, 1)
          reject(new Error('等待服务端帧超时'))
        }, timeoutMs),
      }
      waiter.timer.unref?.()
      this.#waiters.push(waiter)
    })
  }

  /** 等一条完整二进制消息；把分片拼起来。 */
  async nextBinary(timeoutMs = 2_000) {
    const parts = []
    for (;;) {
      const frame = await this.nextFrame(timeoutMs)
      if (frame.opcode === OPCODE.PING) {
        this.sendFrame(OPCODE.PONG, frame.payload)
        continue
      }
      if (frame.opcode === OPCODE.CLOSE) throw new Error(`服务端 close code=${frame.payload.readUInt16BE(0)}`)
      parts.push(frame.payload)
      if (frame.fin) return Buffer.concat(parts)
    }
  }

  /** 等一条恰好只装一个 mux 帧的二进制消息。 */
  async nextMuxFrame(timeoutMs = 2_000) {
    const message = await this.nextBinary(timeoutMs)
    const frames = new FrameDecoder().push(message)
    if (frames.length !== 1) throw new Error(`一条消息应恰好一个 mux 帧，实际 ${frames.length}`)
    return frames[0]
  }

  /** 等一条 close 帧，返回 { code, reason }。 */
  async nextClose(timeoutMs = 2_000) {
    for (;;) {
      const frame = await this.nextFrame(timeoutMs)
      if (frame.opcode !== OPCODE.CLOSE) continue
      const payload = frame.payload
      return {
        code: payload.byteLength >= 2 ? payload.readUInt16BE(0) : 1005,
        reason: payload.byteLength > 2 ? payload.subarray(2).toString('utf8') : '',
      }
    }
  }

  waitClose(timeoutMs = 2_000) {
    if (this.#closed) return Promise.resolve()
    return Promise.race([
      this.#closedPromise,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('等待连接关闭超时')), timeoutMs)
        timer.unref?.()
      }),
    ])
  }

  destroy() {
    this.#socket.destroy()
  }
}

/**
 * 发起一次 `/agent` 握手。
 * - 成功（101）返回 {@link WsClient}；
 * - 失败返回 `{ status, headers, body }`（服务端回 401/400 后关闭）。
 *
 * @param {object} options
 * @param {number} options.port
 * @param {string} [options.host='127.0.0.1']
 * @param {string} [options.token] 省略则不发送 Authorization
 * @param {string} [options.hostId] 省略则不发送 X-DSH-Host-Id
 * @param {string} [options.path='/agent']
 * @param {Record<string,string>} [options.headers]
 * @param {{ca?: string|Buffer, servername?: string, rejectUnauthorized?: boolean}} [options.tls]
 * @param {number} [options.timeoutMs=3000]
 * @returns {Promise<WsClient | {status: number, headers: Record<string,string>, body: string}>}
 */
export function openAgentWs({
  port,
  host = '127.0.0.1',
  token,
  hostId,
  path = '/agent',
  headers = {},
  tls = null,
  timeoutMs = 3_000,
}) {
  const key = randomBytes(16).toString('base64')
  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
  const socket = tls
    ? tlsConnect({ host, port, ...tls })
    : netConnect({ host, port })

  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${host}:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ]
  if (token !== undefined) lines.push(`Authorization: Bearer ${token}`)
  if (hostId !== undefined) lines.push(`X-DSH-Host-Id: ${hostId}`)
  for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
  lines.push('', '')

  return new Promise((resolve, reject) => {
    let raw = Buffer.alloc(0)
    let headParsed = false
    let client = null
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new Error('WebSocket 握手超时'))
    }, timeoutMs)
    timer.unref?.()

    const finish = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const onData = chunk => {
      if (client) {
        client.feed(chunk)
        return
      }
      raw = Buffer.concat([raw, chunk])
      if (headParsed) return
      const parsed = parseHead(raw)
      if (!parsed) return
      headParsed = true
      if (parsed.status === 101) {
        if (parsed.headers['sec-websocket-accept'] !== accept) {
          clearTimeout(timer)
          settled = true
          socket.destroy()
          reject(new Error(
            `Sec-WebSocket-Accept 不匹配: 期望 ${accept}，实际 ${parsed.headers['sec-websocket-accept']}`,
          ))
          return
        }
        // 握手完成：把数据流交给 WsClient 独占，避免同一条 data 事件被喂两次。
        socket.removeListener('data', onData)
        client = new WsClient(socket, { accept })
        finish(client)
        if (parsed.rest.byteLength > 0) client.feed(parsed.rest)
      } else {
        // 错误响应：等 connected 关闭后把 body 一起返回。
        const bodyChunks = [parsed.rest]
        socket.removeListener('data', onData)
        socket.on('data', extra => bodyChunks.push(extra))
        const done = () => finish({
          status: parsed.status,
          headers: parsed.headers,
          body: Buffer.concat(bodyChunks).toString('utf8'),
        })
        socket.once('end', done)
        socket.once('close', done)
      }
    }

    const onClose = () => {
      if (settled) return
      if (client) return
      clearTimeout(timer)
      settled = true
      reject(new Error('握手完成前连接关闭'))
    }

    socket.on('data', onData)
    socket.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (client) client.feed(Buffer.alloc(0))
      reject(error)
    })
    socket.once('close', onClose)
    socket.once(tls ? 'secureConnect' : 'connect', () => socket.write(lines.join('\r\n')))
  })
}
