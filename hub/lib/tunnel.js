/**
 * agent 隧道：握手、host 登记、按 hostId 复用 HTTP 流。
 * 协议见 contracts/v1/mux-mvp.md。
 *
 * 传输层不绑定 TCP：`accept(link)` 接受任何实现 link.js 里 AgentLink 接口的
 * 连接。TCP 路径（本地测试/兼容）由 {@link listen} 提供；生产走 server.js 的
 * `/agent` WSS，把 WsConnection 直接交给 `accept()`，下面所有流逻辑两种传输
 * 完全共用。
 */
import { STATUS_CODES } from 'node:http'
import { createServer } from 'node:net'

import { createTcpLink } from './link.js'
import {
  encodeFrame,
  encodeJsonFrame,
  FrameDecoder,
  FRAME,
  parseJson,
} from './mux.js'
import { HOST_ID_PATTERN, safeEqual } from './protocol.js'

const DEFAULT_OPEN_TIMEOUT_MS = 30_000
const HANDSHAKE_TIMEOUT_MS = 10_000
const MAX_STREAMS = 256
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

/**
 * upgrade（WebSocket 握手）请求要保留的「逐跳」头里，只有这些不能过隧道：
 * `connection` / `upgrade` / `sec-websocket-*` 恰恰是握手语义，必须原样带上。
 */
const UPGRADE_REQUEST_OMIT = new Set([
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
])

/** 101 响应不转发这些头（无 body，且逐跳）。 */
const UPGRADE_RESPONSE_OMIT = new Set([
  ...UPGRADE_REQUEST_OMIT,
  'content-length',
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

/** 浏览器 upgrade 请求头 → OPEN.headers；保留 `upgrade`/`connection`/`sec-websocket-*`。 */
function forwardUpgradeRequestHeaders(headers = {}) {
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (UPGRADE_REQUEST_OMIT.has(name) || name.startsWith('proxy-')) continue
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      result[name] = name === 'cookie' ? value.join('; ') : value.join(', ')
    } else {
      result[name] = String(value)
    }
  }
  // 握手头统一成规范写法；浏览器可能发 `Connection: keep-alive, Upgrade`。
  if (result.upgrade) result.connection = 'Upgrade'
  return result
}

/** agent 的 upgrade 响应头 → 有序 [name, value] 列表（重复头逐条保留）。 */
function forwardUpgradeResponseHeaders(headers) {
  const pairs = []
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return pairs
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase()
    if (UPGRADE_RESPONSE_OMIT.has(name) || name.startsWith('proxy-')) continue
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) pairs.push([name, String(item)])
    } else {
      pairs.push([name, String(value)])
    }
  }
  return pairs
}

/** 把状态行 + 头原样写进原始 socket（用于 101 与升级前的错误响应）。 */
function writeRawResponseHead(socket, status, pairs) {
  if (!socket || socket.destroyed || !socket.writable) return false
  const lines = [`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Unknown'}`]
  for (const [name, value] of pairs) lines.push(`${name}: ${value}`)
  try {
    socket.write(`${lines.join('\r\n')}\r\n\r\n`)
    return true
  } catch {
    return false
  }
}

function cleanName(value, fallback) {
  if (typeof value !== 'string') return fallback
  const name = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 128)
  return name || fallback
}

export class TunnelServer {
  #server
  #token
  #authenticate
  #log
  #openTimeoutMs
  #hosts = new Map()
  #streams = new Map()
  #agents = new Set()
  #links = new Set()
  #nextStreamId = 1
  #listening = false

  /**
   * @param {object} [options]
   * @param {string} [options.token] 旧式全局 agent token（未提供 authenticate 时使用）
   * @param {(token: string) => ({ accountId: string|null }|null)} [options.authenticate]
   *   按 token 找账户；返回 null 表示鉴权失败。由 server.js 接到 AccountStore。
   */
  constructor({
    token = 'dev-agent-token',
    authenticate,
    log = console.log,
    openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
  } = {}) {
    this.#token = String(token)
    this.#authenticate = typeof authenticate === 'function'
      ? authenticate
      : raw => (safeEqual(String(raw), this.#token) ? { accountId: null } : null)
    this.#log = typeof log === 'function' ? log : console.log
    this.#openTimeoutMs = openTimeoutMs
    this.#server = createServer(socket => this.accept(createTcpLink(socket)))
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

  /** 在线 host 的所属账户；host 不在线返回 null。 */
  ownerOf(hostId) {
    const agent = this.#hosts.get(hostId)
    return agent && !agent.closed ? (agent.accountId ?? null) : null
  }

  /**
   * 在线 host 列表（给 /hosts 页面与 /api/hosts 用）。
   * 传 `accountId` 时只返回该账户的主机；不传则返回全部（进程内管理用途）。
   */
  listHosts({ accountId } = {}) {
    return [...this.#hosts.values()]
      .filter(agent => !agent.closed && (accountId === undefined || agent.accountId === accountId))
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

  /**
   * 为一次浏览器 upgrade（WebSocket 握手）在指定 host 上开流。
   * 隧道内只搬原始字节：OPEN → OPEN_OK(101) → DATA 双向 → END/CLOSE。
   * @param req 升级请求（http.IncomingMessage）
   * @param socket 已移交的原始 socket
   * @param head Node 解析器已经读到的、101 之前客户端发来的字节
   * @returns 流对象；host 不在线时返回 null。
   */
  openUpgradeStream(hostId, req, socket, head, options = {}) {
    const agent = this.#hosts.get(hostId)
    if (!agent || agent.closed) return null

    const streamId = this.#nextStreamId
    this.#nextStreamId = streamId >= 0xffffffff ? 1 : streamId + 1

    const stream = {
      id: streamId,
      agent,
      req,
      res: null,
      socket,
      upgrade: true,
      method: req.method || 'GET',
      path: options.path ?? req.url ?? '/',
      status: 0,
      bytes: 0,
      opened: false,
      closed: false,
      done: false,
      paused: false,
      timer: null,
      onDone: options.onDone,
    }
    agent.streams.add(stream)
    this.#streams.set(streamId, stream)

    socket.setNoDelay?.(true)

    const sent = this.#sendJson(agent, FRAME.OPEN, streamId, {
      method: stream.method,
      path: stream.path,
      upgrade: true,
      headers: forwardUpgradeRequestHeaders(req.headers),
    })
    if (!sent) {
      this.#abortStream(stream, { reason: 'write_failed' })
      return stream
    }

    // 客户端在 101 之前已经发出的字节（握手包之后的粘包）作为首块 DATA。
    if (head && head.byteLength > 0) {
      if (!this.#sendData(agent, streamId, head)) {
        this.#abortStream(stream, { reason: 'write_failed' })
        return stream
      }
    }

    // 与 HTTP 流一致：OPEN_OK 超时就把浏览器侧收尾掉。
    stream.timer = setTimeout(() => {
      this.#abortStream(stream, {
        status: 504,
        message: `上游超时：${Math.round(this.#openTimeoutMs / 1000)} 秒内未完成握手`,
        reason: 'open_timeout',
        notifyAgent: true,
      })
    }, this.#openTimeoutMs)
    stream.timer.unref?.()

    socket.on('data', chunk => {
      if (stream.closed || chunk.byteLength === 0) return
      if (!this.#sendData(agent, streamId, chunk)) {
        this.#abortStream(stream, { reason: 'agent_write_failed', notifyAgent: false })
      }
    })
    socket.on('error', () => {
      this.#abortStream(stream, { reason: 'client_error', notifyAgent: true, silent: true })
    })
    socket.on('end', () => {
      this.#abortStream(stream, { reason: 'client_end', notifyAgent: true, silent: true })
    })
    socket.on('close', () => {
      this.#abortStream(stream, { reason: 'client_closed', notifyAgent: true, silent: true })
    })
    // 浏览器侧写不动时暂停 agent socket，drain 后恢复（与 HTTP 流一致）。
    socket.on('drain', () => this.#releaseStream(stream))

    return stream
  }

  /** 关闭监听；断开所有 agent（含握手中连接）。 */
  async close() {
    for (const agent of [...this.#agents]) {
      this.#retire(agent, 'server_shutdown', { notify: true })
    }
    for (const link of this.#links) link.destroy()
    this.#hosts.clear()
    if (!this.#listening) return
    this.#listening = false
    await new Promise(resolve => this.#server.close(() => resolve()))
  }

  /**
   * 接受一条 agent 连接（TCP 或已握手的 WSS），并开始等 HELLO。
   * @param {object} link 实现 link.js 里 AgentLink 接口的连接
   * @param {{transport?: 'tcp'|'ws', transportHostId?: string, accountId?: string|null}} [meta]
   */
  accept(link, meta = {}) {
    if (!link) throw new Error('accept 需要连接')
    link.setNoDelay?.(true)
    link.setKeepAlive?.(true, 30_000)

    const agent = {
      link,
      transport: meta.transport ?? 'tcp',
      /** WS 握手头里带来的 hostId，仅供日志对照；权威值仍以 HELLO 为准。 */
      transportHostId: meta.transportHostId ?? null,
      /** 握手阶段（WS Bearer / TCP HELLO token）已确认的账户；HELLO 里会再校验一次。 */
      accountId: meta.accountId ?? null,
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
    this.#links.add(link)

    agent.handshakeTimer = setTimeout(() => {
      if (!agent.hello) this.#retire(agent, 'hello_timeout', { notify: true })
    }, HANDSHAKE_TIMEOUT_MS)
    agent.handshakeTimer.unref?.()

    link.onData(chunk => this.#onSocketData(agent, chunk))
    link.onError(error => {
      this.#log(
        `[tunnel] agent 连接错误 transport=${agent.transport} hostId=${agent.hostId ?? '?'}: ${error.message}`,
      )
    })
    link.onClose(() => {
      this.#links.delete(link)
      this.#agents.delete(agent)
      this.#retire(agent, 'socket_closed', { notify: false })
    })
    return agent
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
    if (typeof hello.token !== 'string') {
      this.#retire(agent, 'auth_failed', { notify: true })
      return
    }
    const auth = this.#authenticate(hello.token)
    if (!auth || (agent.accountId && auth.accountId !== agent.accountId)) {
      this.#retire(agent, 'auth_failed', { notify: true })
      return
    }
    if (typeof hello.hostId !== 'string' || !HOST_ID_PATTERN.test(hello.hostId)) {
      this.#retire(agent, 'bad_host_id', { notify: true })
      return
    }

    // hostId 全局唯一：别的账户已占用时不抢占，直接拒绝这条连接
    // （同账户重连仍按旧行为替换）。
    const existing = this.#hosts.get(hello.hostId)
    if (existing && existing !== agent && existing.accountId !== auth.accountId) {
      this.#log(`[tunnel] 拒绝 agent 连接 hostId=${hello.hostId}：已被其他账户占用`)
      this.#retire(agent, 'host_id_taken', { notify: true })
      return
    }

    agent.hostId = hello.hostId
    agent.name = cleanName(hello.name, hello.hostId)
    agent.connectedAt = new Date().toISOString()
    agent.accountId = auth.accountId ?? null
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
    const transportNote = agent.transport === 'ws' && agent.transportHostId
      && agent.transportHostId !== agent.hostId
      ? ` transportHostId=${agent.transportHostId}`
      : ''
    this.#log(
      `[tunnel] host 上线 hostId=${agent.hostId} name=${agent.name}`
      + ` transport=${agent.transport}${transportNote} connectedAt=${agent.connectedAt}`,
    )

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
    if (stream.upgrade) {
      this.#onUpgradeOpenOk(stream, value)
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

  /**
   * upgrade 流的 OPEN_OK：
   * - 101 → 把握手响应原样写回浏览器，之后 DATA 双向搬字节；
   * - 其它 → 把状态行写回浏览器并关闭（不留半开连接）。
   */
  #onUpgradeOpenOk(stream, value) {
    const { socket } = stream
    if (!socket || socket.destroyed || !socket.writable) {
      this.#abortStream(stream, { status: 499, reason: 'client_closed', notifyAgent: true })
      return
    }

    clearTimeout(stream.timer)
    stream.timer = null
    stream.status = value.status
    stream.opened = true

    if (value.status !== 101) {
      const pairs = forwardUpgradeResponseHeaders(value.headers)
        .filter(([name]) => name !== 'connection' && name !== 'content-length')
      pairs.push(['content-length', '0'], ['connection', 'close'])
      writeRawResponseHead(socket, value.status, pairs)

      stream.closed = true
      this.#cleanupStream(stream)
      this.#sendJson(stream.agent, FRAME.CLOSE, stream.id, { reason: 'upstream_not_101' })
      try {
        socket.end()
      } catch {
        socket.destroy()
      }
      const timer = setTimeout(() => socket.destroy(), 1_000)
      timer.unref?.()
      this.#done(stream, value.status, 'not_101')
      return
    }

    const pairs = forwardUpgradeResponseHeaders(value.headers)
    if (!pairs.some(([name]) => name === 'upgrade')) pairs.push(['upgrade', 'websocket'])
    if (!pairs.some(([name]) => name === 'connection')) pairs.push(['connection', 'Upgrade'])
    if (!writeRawResponseHead(socket, 101, pairs)) {
      this.#abortStream(stream, {
        status: 502,
        message: '握手响应无法写入',
        reason: 'handshake_write_failed',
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
    if (payload.byteLength === 0) return
    if (stream.upgrade) {
      const { socket } = stream
      if (!socket || socket.destroyed || socket.writableEnded) return
      stream.bytes += payload.byteLength
      let writable
      try {
        writable = socket.write(payload)
      } catch {
        this.#abortStream(stream, { reason: 'client_write_failed', notifyAgent: true })
        return
      }
      // 浏览器侧背压：暂停 agent 连接，drain 后恢复（见 openUpgradeStream 的 drain 监听）。
      if (!writable && !stream.paused) {
        stream.paused = true
        agent.blocked.add(stream)
        agent.link.pause()
      }
      return
    }
    if (stream.res.writableEnded || stream.res.destroyed) return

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

    // 浏览器侧背压：暂停 agent 连接，drain 后恢复（不实现 WINDOW 流控）。
    if (!writable && !stream.paused) {
      stream.paused = true
      agent.blocked.add(stream)
      agent.link.pause()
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

    if (stream.upgrade) {
      const { socket } = stream
      if (socket && !socket.destroyed) {
        try {
          socket.end()
        } catch {
          socket.destroy()
        }
        // 对端不回 FIN 时兜底销毁，避免挂住 fd。
        const timer = setTimeout(() => socket.destroy(), 5_000)
        timer.unref?.()
      }
      this.#done(stream, stream.status, 'end')
      return
    }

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

    if (stream.upgrade) {
      const { socket } = stream
      if (socket && !socket.destroyed) {
        // 还没回 101：浏览器仍在等握手响应，可以回一个普通 HTTP 错误；
        // 已经 101：只能直接销毁，避免把错误文本混进 WS 字节流。
        if (!stream.opened && !silent && socket.writable) {
          const body = Buffer.from(message, 'utf8')
          const head = [
            `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`,
            'content-type: text/plain; charset=utf-8',
            `content-length: ${body.byteLength}`,
            'cache-control: no-store',
            'connection: close',
            '',
            '',
          ].join('\r\n')
          try {
            socket.end(Buffer.concat([Buffer.from(head, 'utf8'), body]))
          } catch {
            socket.destroy()
          }
          const timer = setTimeout(() => socket.destroy(), 1_000)
          timer.unref?.()
        } else {
          socket.destroy()
        }
      }
      // 已经回过 101 就按 101 记日志，别把正常关闭误报成 502。
      this.#done(stream, stream.opened ? stream.status : status, reason)
      return
    }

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
    if (agent.blocked.size === 0 && !agent.link.destroyed) agent.link.resume()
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

    const { link } = agent
    if (!link.destroyed) {
      if (notify) {
        try {
          link.end(encodeJsonFrame(FRAME.CLOSE, 0, { reason }))
        } catch {
          link.destroy()
        }
        const timer = setTimeout(() => link.destroy(), 1_000)
        timer.unref?.()
      } else {
        link.destroy()
      }
    }

    if (wasOnline) {
      this.#log(`[tunnel] host 下线 hostId=${agent.hostId} transport=${agent.transport} reason=${reason}`)
    } else if (agent.hello) {
      this.#log(`[tunnel] 旧连接关闭 hostId=${agent.hostId} transport=${agent.transport} reason=${reason}`)
    } else {
      this.#log(`[tunnel] 拒绝 agent 连接 transport=${agent.transport} reason=${reason}`)
    }
  }

  #send(agent, frame) {
    const { link } = agent
    if (!link || link.destroyed || !link.writable) return false
    return link.write(frame)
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
