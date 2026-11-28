/**
 * agent TCP 隧道：握手、host 登记、按 hostId 复用 HTTP 流。
 * 协议见 contracts/v1/mux-mvp.md。
 */
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:net'

import {
  encodeFrame,
  encodeJsonFrame,
  FrameDecoder,
  FRAME,
  parseJson,
} from './mux.js'

const DEFAULT_OPEN_TIMEOUT_MS = 30_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const MAX_STREAMS = 256
const HOST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ERROR_HEADERS = Object.freeze({
  'content-type': 'text/plain; charset=utf-8',
  'cache-control': 'no-store',
})
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** 逐跳头不跨代理转发。 */
function isHopByHop(name) {
  return HOP_BY_HOP.has(name) || name.startsWith('proxy-')
}

/** 浏览器请求头 → OPEN.headers（名称小写，去掉逐跳头）。 */
function forwardRequestHeaders(headers = {}) {
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (isHopByHop(name) || value === undefined || value === null) continue
    if (Array.isArray(value)) {
      result[name] = name === 'cookie' ? value.join('; ') : value.join(', ')
    } else {
      result[name] = String(value)
    }
  }
  return result
}

/** agent 响应头 → 浏览器响应头；保留数组（set-cookie 必须原样透传）。 */
function forwardResponseHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {}
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (isHopByHop(name) || value === undefined || value === null) continue
    result[name] = value
  }
  return result
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8')
  const b = Buffer.from(String(right), 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function cleanName(value, fallback) {
  if (typeof value !== 'string') return fallback
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 128)
  return name || fallback
}

export class TunnelServer {
  #server
  #token
  #log
  #openTimeoutMs
  #hosts = new Map()
  #streams = new Map()
  #agents = new Set()
  #sockets = new Set()
  #nextStreamId = 1
  #listening = false

  constructor({ token = 'dev-agent-token', log = console.log, openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS } = {}) {
    this.#token = String(token)
    this.#log = typeof log === 'function' ? log : console.log
    this.#openTimeoutMs = openTimeoutMs
    this.#server = createServer(socket => this.#onConnection(socket))
    this.#server.on('error', error => this.#log(`[tunnel] 服务错误: ${error.message}`))
  }

  /** 监听隧道端口；port 传 0 时由系统分配。 */
  listen(port, host = '0.0.0.0') {
    return new Promise((resolve, reject) => {
      const onError = error => {
        this.#server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        this.#server.off('error', onError)
        this.#listening = true
        resolve(this.address())
      }
      this.#server.once('error', onError)
      this.#server.once('listening', onListening)
      this.#server.listen(port, host)
    })
  }

  address() {
    const address = this.#server.address()
    if (!address || typeof address === 'string') return null
    return { address: address.address, family: address.family, port: address.port }
  }

  hasHost(hostId) {
    const agent = this.#hosts.get(hostId)
    return Boolean(agent && !agent.closed)
  }

  /** 在线 host 列表（给 /hosts 页面用）。 */
  listHosts() {
    return [...this.#hosts.values()]
      .filter(agent => !agent.closed)
      .map(agent => ({
        hostId: agent.hostId,
        name: agent.name,
        connectedAt: agent.connectedAt,
      }))
      .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt) || a.hostId.localeCompare(b.hostId))
  }

  /**
   * 为一次浏览器请求在指定 host 上开流。
   * @returns 流对象；host 不在线时返回 null。
   */
  openStream(hostId, req, res, options = {}) {
    const agent = this.#hosts.get(hostId)
    if (!agent || agent.closed) return null

    const streamId = this.#nextStreamId
    this.#nextStreamId = streamId >= 0xffffffff ? 1 : streamId + 1

    const stream = {
      id: streamId,
      agent,
      req,
      res,
      method: req.method || 'GET',
      path: options.path ?? req.url ?? '/',
      status: 0,
      bytes: 0,
      opened: false,
      closed: false,
      done: false,
      reqEnded: false,
      paused: false,
      timer: null,
      onDone: options.onDone,
    }
    agent.streams.add(stream)
    this.#streams.set(streamId, stream)

    const sent = this.#sendJson(agent, FRAME.OPEN, streamId, {
      method: stream.method,
      path: stream.path,
      headers: forwardRequestHeaders(req.headers),
    })
    if (!sent) {
      req.resume()
      this.#abortStream(stream, {
        status: 502,
        message: '主机连接已断开',
        reason: 'write_failed',
      })
      return stream
    }

    // 30s 内没有 OPEN_OK 就超时（拿到响应头后清除）。
    stream.timer = setTimeout(() => {
      this.#abortStream(stream, {
        status: 504,
        message: `上游超时：${Math.round(this.#openTimeoutMs / 1000)} 秒内未收到响应头`,
        reason: 'open_timeout',
        notifyAgent: true,
      })
    }, this.#openTimeoutMs)
    stream.timer.unref?.()

    res.once('close', () => {
      if (stream.closed || res.writableEnded) return
      this.#abortStream(stream, {
        status: 499,
        reason: 'client_closed',
        notifyAgent: true,
        silent: true,
      })
    })
    res.once('error', () => {
      this.#abortStream(stream, { status: 502, reason: 'response_error', notifyAgent: true })
    })
    req.once('error', () => {
      this.#abortStream(stream, { status: 502, reason: 'request_error', notifyAgent: true })
    })
    req.once('end', () => {
      if (stream.closed || stream.reqEnded) return
      stream.reqEnded = true
      this.#send(agent, encodeFrame(FRAME.END, streamId))
    })
    req.on('data', chunk => {
      if (stream.closed || chunk.byteLength === 0) return
      this.#sendData(agent, streamId, chunk)
    })
    // 极端情况下请求体在开流前已读完（例如外部直接调用），补发 END。
    if (req.readableEnded) {
      stream.reqEnded = true
      this.#send(agent, encodeFrame(FRAME.END, streamId))
    }

    return stream
  }

  /** 关闭监听；断开所有 agent（含握手中连接）。 */
  async close() {
    for (const agent of [...this.#agents]) {
      this.#retire(agent, 'server_shutdown', { notify: true })
    }
    for (const socket of this.#sockets) socket.destroy()
    this.#hosts.clear()
    if (!this.#listening) return
    this.#listening = false
    await new Promise(resolve => this.#server.close(() => resolve()))
  }

  #onConnection(socket) {
    socket.setNoDelay(true)
    socket.setKeepAlive(true, 30_000)

    const agent = {
      socket,
      decoder: new FrameDecoder(),
      hostId: null,
      name: null,
      connectedAt: null,
      hello: false,
      closed: false,
      handshakeTimer: null,
      streams: new Set(),
      blocked: new Set(),
    }
    this.#agents.add(agent)
    this.#sockets.add(socket)

    agent.handshakeTimer = setTimeout(() => {
      if (!agent.hello) this.#retire(agent, 'hello_timeout', { notify: true })
    }, HANDSHAKE_TIMEOUT_MS)
    agent.handshakeTimer.unref?.()

    socket.on('data', chunk => this.#onSocketData(agent, chunk))
    socket.on('error', error => {
      this.#log(`[tunnel] agent 连接错误 hostId=${agent.hostId ?? '?'}: ${error.message}`)
    })
    socket.on('close', () => {
      this.#sockets.delete(socket)
      this.#agents.delete(agent)
      this.#retire(agent, 'socket_closed', { notify: false })
    })
  }

  #onSocketData(agent, chunk) {
    if (agent.closed) return
    let frames
    try {
      frames = agent.decoder.push(chunk)
    } catch (error) {
      const reason = error.code === 'ERR_FRAME_TOO_LARGE' ? 'frame_too_large' : 'protocol_error'
      this.#log(`[tunnel] agent 帧解码失败 hostId=${agent.hostId ?? '?'}: ${error.message}`)
      this.#retire(agent, reason, { notify: true })
      return
    }
    for (const frame of frames) {
      if (agent.closed) break
      this.#onFrame(agent, frame)
    }
  }

  #onFrame(agent, frame) {
    const { type, streamId, payload } = frame

    if (!agent.hello) {
      if (type !== FRAME.HELLO || streamId !== 0) {
        this.#retire(agent, 'hello_required', { notify: true })
        return
      }
      this.#onHello(agent, payload)
      return
    }

    switch (type) {
      case FRAME.HELLO:
        this.#retire(agent, 'duplicate_hello', { notify: true })
        return
      case FRAME.PING:
        if (streamId === 0) this.#send(agent, encodeFrame(FRAME.PONG, 0, payload))
        return
      case FRAME.PONG:
        return
      case FRAME.CLOSE:
        if (streamId === 0) {
          this.#retire(agent, 'agent_closed', { notify: false })
        } else {
          this.#onStreamClose(agent, streamId, payload)
        }
        return
      case FRAME.OPEN_OK:
        this.#onOpenOk(agent, streamId, payload)
        return
      case FRAME.DATA:
        this.#onDataFrame(agent, streamId, payload)
        return
      case FRAME.END:
        this.#onEnd(agent, streamId)
        return
      default:
        this.#log(`[tunnel] 忽略未知帧 type=0x${type.toString(16)} streamId=${streamId}`)
    }
  }

  #onHello(agent, payload) {
    const hello = parseJson(payload)
    if (!hello || typeof hello !== 'object' || Array.isArray(hello)) {
      this.#retire(agent, 'bad_hello', { notify: true })
      return
    }
    if (typeof hello.token !== 'string' || !safeEqual(hello.token, this.#token)) {
      this.#retire(agent, 'auth_failed', { notify: true })
      return
    }
    if (typeof hello.hostId !== 'string' || !HOST_ID_PATTERN.test(hello.hostId)) {
      this.#retire(agent, 'bad_host_id', { notify: true })
      return
    }

    agent.hostId = hello.hostId
    agent.name = cleanName(hello.name, hello.hostId)
    agent.connectedAt = new Date().toISOString()
    agent.hello = true
    clearTimeout(agent.handshakeTimer)
    agent.handshakeTimer = null

    const old = this.#hosts.get(agent.hostId)
    if (!this.#sendJson(agent, FRAME.HELLO_OK, 0, {
      hostId: agent.hostId,
      maxStreams: MAX_STREAMS,
    })) {
      this.#retire(agent, 'hello_failed', { notify: false })
      return
    }

    this.#hosts.set(agent.hostId, agent)
    this.#log(`[tunnel] host 上线 hostId=${agent.hostId} name=${agent.name} connectedAt=${agent.connectedAt}`)

    if (old && old !== agent) {
      this.#retire(old, 'replaced', { notify: true })
    }
  }

  #onOpenOk(agent, streamId, payload) {
    const stream = this.#streams.get(streamId)
    if (!stream || stream.agent !== agent || stream.closed || stream.opened) return

    const value = parseJson(payload)
    if (!value || !Number.isInteger(value.status) || value.status < 100 || value.status > 599) {
      this.#abortStream(stream, {
        status: 502,
        message: '上游返回了非法的响应头',
        reason: 'bad_open_ok',
        notifyAgent: true,
      })
      return
    }
    if (stream.res.destroyed || stream.res.writableEnded) {
      this.#abortStream(stream, { status: 499, reason: 'client_closed', notifyAgent: true })
      return
    }

    try {
      stream.status = value.status
      stream.opened = true
      clearTimeout(stream.timer)
      stream.timer = null
      stream.res.writeHead(value.status, forwardResponseHeaders(value.headers))
      stream.res.flushHeaders?.()
    } catch (error) {
      this.#log(`[tunnel] 写响应头失败 hostId=${agent.hostId} streamId=${streamId}: ${error.message}`)
      this.#abortStream(stream, {
        status: 502,
        message: '上游响应头无法写入',
        reason: 'bad_headers',
        notifyAgent: true,
      })
    }
  }

  #onDataFrame(agent, streamId, payload) {
    const stream = this.#streams.get(streamId)
    if (!stream || stream.agent !== agent || stream.closed) return
    if (!stream.opened) {
      this.#abortStream(stream, {
        status: 502,
        message: '协议错误：OPEN_OK 之前收到响应体',
        reason: 'data_before_open_ok',
        notifyAgent: true,
      })
      return
    }
    if (payload.byteLength === 0 || stream.res.writableEnded || stream.res.destroyed) return

    stream.bytes += payload.byteLength
    let writable
    try {
      writable = stream.res.write(payload)
    } catch (error) {
      this.#abortStream(stream, {
        status: 502,
        message: '写响应体失败',
        reason: 'response_write_failed',
        notifyAgent: true,
      })
      return
    }

    // 浏览器侧背压：暂停 agent socket，drain 后恢复（不实现 WINDOW 流控）。
    if (!writable && !stream.paused) {
      stream.paused = true
      agent.blocked.add(stream)
      agent.socket.pause()
      stream.res.once('drain', () => this.#releaseStream(stream))
    }
  }

  #onEnd(agent, streamId) {
    const stream = this.#streams.get(streamId)
    if (!stream || stream.agent !== agent || stream.closed) return
    if (!stream.opened) {
      this.#abortStream(stream, {
        status: 502,
        message: '协议错误：OPEN_OK 之前收到 END',
        reason: 'end_before_open_ok',
        notifyAgent: true,
      })
      return
    }

    stream.closed = true
    clearTimeout(stream.timer)
    stream.timer = null
    this.#cleanupStream(stream)
    try {
      stream.res.end()
    } catch {
      stream.res.destroy()
    }
    this.#done(stream, stream.status, 'end')
  }

  #onStreamClose(agent, streamId, payload) {
    const stream = this.#streams.get(streamId)
    if (!stream || stream.agent !== agent || stream.closed) return
    const reason = parseJson(payload)?.reason ?? 'agent_closed'
    this.#abortStream(stream, {
      status: 502,
      message: '主机中止了请求',
      reason: String(reason),
      notifyAgent: false,
    })
  }

  #abortStream(stream, {
    status = 502,
    message = '主机连接已断开',
    reason = 'agent_closed',
    notifyAgent = false,
    silent = false,
  } = {}) {
    if (stream.closed) return
    stream.closed = true
    clearTimeout(stream.timer)
    stream.timer = null

    if (notifyAgent) {
      this.#sendJson(stream.agent, FRAME.CLOSE, stream.id, { reason })
    }
    this.#cleanupStream(stream)

    const { res } = stream
    if (!silent) {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        try {
          res.writeHead(status, ERROR_HEADERS)
          res.end(message)
        } catch {
          res.destroy()
        }
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy()
      }
    }
    this.#done(stream, status, reason)
  }

  #cleanupStream(stream) {
    const { agent } = stream
    agent.streams.delete(stream)
    if (this.#streams.get(stream.id) === stream) this.#streams.delete(stream.id)
    this.#releaseStream(stream)
  }

  #releaseStream(stream) {
    if (!stream.paused) return
    stream.paused = false
    const { agent } = stream
    agent.blocked.delete(stream)
    if (agent.blocked.size === 0 && !agent.socket.destroyed) agent.socket.resume()
  }

  #done(stream, status, reason) {
    if (stream.done) return
    stream.done = true
    try {
      stream.onDone?.({
        hostId: stream.agent.hostId,
        method: stream.method,
        path: stream.path,
        status,
        bytes: stream.bytes,
        reason,
      })
    } catch (error) {
      this.#log(`[tunnel] onDone 回调失败: ${error.message}`)
    }
  }

  /** 断开一条 agent 连接，并收尾其所有流。 */
  #retire(agent, reason, { notify = true } = {}) {
    if (agent.closed) return
    agent.closed = true
    clearTimeout(agent.handshakeTimer)
    agent.handshakeTimer = null

    const wasOnline = Boolean(agent.hostId) && this.#hosts.get(agent.hostId) === agent
    if (wasOnline) {
      this.#hosts.delete(agent.hostId)
    }

    // 先把流级 CLOSE 发出去，再发连接级 CLOSE。
    for (const stream of [...agent.streams]) {
      if (notify) this.#sendJson(agent, FRAME.CLOSE, stream.id, { reason })
      this.#abortStream(stream, { reason, notifyAgent: false })
    }

    const { socket } = agent
    if (!socket.destroyed) {
      if (notify) {
        try {
          socket.end(encodeJsonFrame(FRAME.CLOSE, 0, { reason }))
        } catch {
          socket.destroy()
        }
        const timer = setTimeout(() => socket.destroy(), 1_000)
        timer.unref?.()
      } else {
        socket.destroy()
      }
    }

    if (wasOnline) {
      this.#log(`[tunnel] host 下线 hostId=${agent.hostId} reason=${reason}`)
    } else if (agent.hello) {
      this.#log(`[tunnel] 旧连接关闭 hostId=${agent.hostId} reason=${reason}`)
    } else {
      this.#log(`[tunnel] 拒绝 agent 连接 reason=${reason}`)
    }
  }

  #send(agent, frame) {
    const { socket } = agent
    if (!socket || socket.destroyed || !socket.writable) return false
    try {
      socket.write(frame)
      return true
    } catch {
      return false
    }
  }

  #sendJson(agent, type, streamId, value) {
    try {
      return this.#send(agent, encodeJsonFrame(type, streamId, value))
    } catch {
      return false
    }
  }

  /** DATA 按 1 MiB 上限切分后发送。 */
  #sendData(agent, streamId, chunk) {
    for (let offset = 0; offset < chunk.byteLength; offset += 1024 * 1024) {
      const part = chunk.subarray(offset, Math.min(offset + 1024 * 1024, chunk.byteLength))
      if (!this.#send(agent, encodeFrame(FRAME.DATA, streamId, part))) return false
    }
    return true
  }
}

export { DEFAULT_OPEN_TIMEOUT_MS, MAX_STREAMS }
