/**
 * connector → hub 的出站隧道。
 *
 * 连接由本端发起（Host 不监听公网端口），承载 hub 转来的 HTTP 流：
 * OPEN → 转发到本地主监听 → OPEN_OK/DATA/END。协议见 contracts/v1/mux-mvp.md。
 */
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { URL } from 'node:url'

import { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME, parseJson } from './mux.js'

const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const HEARTBEAT_MS = 25_000

/** 去掉逐跳头，避免代理语义冲突。 */
function stripHopByHop(headers) {
  const result = {}
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding'
      || lower === 'upgrade' || lower === 'proxy-connection' || lower.startsWith('proxy-')) continue
    result[key] = value
  }
  return result
}

/** upgrade 请求不能剥掉的是握手语义头；只去掉真正无意义的逐跳头。 */
const UPGRADE_OMIT = new Set([
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
])

/** upgrade 请求头 → 本地请求头：保留 `upgrade`/`connection`/`sec-websocket-*`。 */
function forwardUpgradeHeaders(headers) {
  const result = {}
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase()
    if (UPGRADE_OMIT.has(lower) || lower.startsWith('proxy-')) continue
    if (value === undefined || value === null) continue
    result[lower] = Array.isArray(value)
      ? value.join(lower === 'cookie' ? '; ' : ', ')
      : String(value)
  }
  if (result.upgrade) result.connection = 'Upgrade'
  return result
}

/**
 * 创建出站隧道。
 * @param ctx 插件上下文（用 ctx.get('webServer') 取主监听地址）
 * @param options.log 日志
 */
export function createAgentLink(ctx, { log = console } = {}) {
  const state = {
    connected: false,
    connecting: false,
    hostId: null,
    hubHost: null,
    hubPort: null,
    name: null,
    connectedAt: null,
    lastError: null,
    streams: 0,
  }

  let socket = null
  let decoder = null
  let reconnectTimer = null
  let heartbeatTimer = null
  let reconnectDelay = RECONNECT_MIN_MS
  let disposed = false
  let config = null
  /** 连接代号：主动重连/断开后，旧 socket 的 close 事件不再触发自动重连。 */
  let generation = 0
  /** streamId -> { req, ended } */
  const active = new Map()

  function setError(message) {
    state.lastError = message
    log.warn?.('[dsh-access] hub 隧道:', message)
  }

  /** 取主监听 origin。 */
  function localOrigin() {
    const webServer = ctx.get?.('webServer')
    if (!webServer?.getOrigin) throw new Error('没有主监听，无法转发')
    return webServer.getOrigin()
  }

  /** 为本机取一张 owner cookie（hub 侧用户由 hub 认证，这里只代表本机身份）。 */
  async function localOwnerCookie() {
    const connection = ctx.get?.('connection')
    if (!connection?.authenticatedUrl) throw new Error('connection 不可用')
    const origin = localOrigin()
    const tokenized = new URL(connection.authenticatedUrl(origin))
    const response = await new Promise((resolve, reject) => {
      const target = new URL(origin)
      const req = httpRequest({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 80,
        path: `${tokenized.pathname}${tokenized.search}`,
        method: 'GET',
        headers: { host: target.host },
      }, resolve)
      req.on('error', reject)
      req.end()
    })
    response.resume()
    const setCookie = response.headers['set-cookie']
    if (!setCookie?.length) throw new Error(`本机会话换取失败: ${response.statusCode}`)
    return setCookie[0].split(';')[0]
  }

  function sendRaw(frame) {
    if (socket && !socket.destroyed) socket.write(frame)
  }

  function sendJson(type, streamId, value) {
    sendRaw(encodeJsonFrame(type, streamId, value))
  }

  /** 结束一条流并释放计数。 */
  function release(streamId) {
    if (active.delete(streamId)) state.streams = Math.max(0, state.streams - 1)
  }

  /** 把等待期间早到的 DATA 回放给本地可写目标。 */
  function flushBuffered(entry, target) {
    if (!entry.buffered) return
    const chunks = entry.buffered
    entry.buffered = null
    for (const chunk of chunks) {
      try {
        target.write(chunk)
      } catch {
        // 目标已关闭：由 close/error 事件收尾。
      }
    }
    if (entry.ended) {
      try {
        target.end()
      } catch {
        // ignore
      }
    }
  }

  /** 处理 hub 发来的 OPEN：转发到本地主监听（HTTP 或 upgrade）。 */
  async function handleOpen(streamId, payload) {
    const request = parseJson(payload)
    if (!request) {
      sendJson(FRAME.CLOSE, streamId, { reason: 'bad-open' })
      return
    }
    state.streams += 1
    // 先登记再 await：hub 可能在我们换会话期间就发来 DATA/END，丢了会挂住 GET / 握手。
    const entry = {
      req: null,
      pending: null,
      ended: false,
      buffered: [],
      closed: false,
      upgrade: request.upgrade === true,
    }
    active.set(streamId, entry)

    if (entry.upgrade) {
      await handleUpgradeOpen(streamId, request, entry)
      return
    }

    let cookie
    try {
      cookie = await localOwnerCookie()
    } catch (error) {
      setError(`换取本机会话失败: ${error.message}`)
      sendJson(FRAME.CLOSE, streamId, { reason: 'local-auth-failed' })
      release(streamId)
      return
    }
    if (entry.closed) {
      release(streamId)
      return
    }

    const target = new URL(localOrigin())
    const headers = stripHopByHop(request.headers ?? {})
    headers.host = target.host
    headers.cookie = cookie
    // 浏览器带的是 hub 的 Origin；dsh 的同源校验只认本地 origin，必须改写。
    if (headers.origin) headers.origin = target.origin
    if (headers.referer) {
      try { const ref = new URL(headers.referer); headers.referer = target.origin + ref.pathname + ref.search } catch { delete headers.referer }
    }

    const upstream = httpRequest({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || 80,
      path: request.path || '/',
      method: request.method || 'GET',
      headers,
    }, response => {
      sendJson(FRAME.OPEN_OK, streamId, {
        status: response.statusCode ?? 502,
        headers: stripHopByHop(response.headers),
      })
      response.on('data', chunk => sendRaw(encodeFrame(FRAME.DATA, streamId, chunk)))
      response.on('end', () => {
        sendRaw(encodeFrame(FRAME.END, streamId))
        release(streamId)
      })
      response.on('error', () => {
        sendJson(FRAME.CLOSE, streamId, { reason: 'upstream-error' })
        release(streamId)
      })
    })
    upstream.on('error', error => {
      sendJson(FRAME.CLOSE, streamId, { reason: `connect-failed: ${error.message}` })
      release(streamId)
    })

    entry.req = upstream
    // 回放 await 期间早到的请求体。
    flushBuffered(entry, upstream)
  }

  /**
   * upgrade 分支：向本地主监听发起同样的握手请求。
   * 拿到 101 后 OPEN_OK，之后只搬原始字节；早到的 DATA 先缓冲，等 socket 就绪再回放。
   */
  async function handleUpgradeOpen(streamId, request, entry) {
    let cookie
    try {
      cookie = await localOwnerCookie()
    } catch (error) {
      setError(`换取本机会话失败: ${error.message}`)
      sendJson(FRAME.CLOSE, streamId, { reason: 'local-auth-failed' })
      destroyEntry(entry)
      release(streamId)
      return
    }
    if (entry.closed) {
      release(streamId)
      return
    }

    const target = new URL(localOrigin())
    const headers = forwardUpgradeHeaders(request.headers)
    headers.host = target.host
    headers.cookie = cookie
    // 浏览器带的是 hub 的 Origin；dsh 的同源校验只认本地 origin，必须改写。
    if (headers.origin) headers.origin = target.origin
    if (headers.referer) {
      try { const ref = new URL(headers.referer); headers.referer = target.origin + ref.pathname + ref.search } catch { delete headers.referer }
    }
    // 主监听会校验 Origin 与本地同源；隧道是受信代理，改写成本地 origin。
    // （浏览器看到的是 hub 的 origin，例如 http://127.0.0.1:8787。）
    if (headers.origin) headers.origin = target.origin

    let upstream
    try {
      upstream = httpRequest({
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 80,
        path: request.path || '/',
        method: request.method || 'GET',
        headers,
      })
    } catch (error) {
      sendJson(FRAME.CLOSE, streamId, { reason: `connect-failed: ${error.message}` })
      destroyEntry(entry)
      release(streamId)
      return
    }
    entry.pending = upstream

    upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      if (entry.closed) {
        upstreamSocket.destroy()
        return
      }
      entry.pending = null
      entry.req = upstreamSocket
      upstreamSocket.setNoDelay?.(true)

      // 先发 OPEN_OK 再搬字节：hub 收到 101 才会把状态行写回浏览器。
      sendJson(FRAME.OPEN_OK, streamId, {
        status: response.statusCode ?? 101,
        headers: response.headers,
        upgrade: true,
      })
      if (upstreamHead?.byteLength) {
        sendRaw(encodeFrame(FRAME.DATA, streamId, upstreamHead))
      }
      // 握手期间浏览器/hub 早到的字节（含 hub 的 head）在这里补发。
      flushBuffered(entry, upstreamSocket)

      upstreamSocket.on('data', chunk => {
        if (!entry.closed) sendRaw(encodeFrame(FRAME.DATA, streamId, chunk))
      })
      upstreamSocket.on('end', () => finishUpgrade(streamId, entry))
      upstreamSocket.on('close', () => finishUpgrade(streamId, entry))
      upstreamSocket.on('error', () => {
        try { upstreamSocket.destroy() } catch { /* ignore */ }
        finishUpgrade(streamId, entry)
      })
    })

    // 非 101：上游拒绝了握手。把状态交给 hub，由 hub 写回浏览器并关闭。
    upstream.on('response', response => {
      if (entry.closed) {
        response.resume()
        return
      }
      entry.pending = null
      sendJson(FRAME.OPEN_OK, streamId, {
        status: response.statusCode ?? 502,
        headers: response.headers,
        upgrade: true,
      })
      response.resume()
      const done = () => release(streamId)
      response.on('end', done)
      response.on('error', done)
    })

    upstream.on('error', error => {
      if (entry.closed) return
      entry.closed = true
      entry.buffered = null
      sendJson(FRAME.CLOSE, streamId, { reason: `connect-failed: ${error.message}` })
      release(streamId)
    })

    upstream.end()
  }

  /** upgrade 流的上游结束：通知 hub 一次 END，然后释放。 */
  function finishUpgrade(streamId, entry) {
    if (entry.closed) return
    entry.closed = true
    entry.buffered = null
    sendRaw(encodeFrame(FRAME.END, streamId))
    release(streamId)
  }

  /** 彻底丢弃一条流：中止未完成的握手请求与已建立的 socket。 */
  function destroyEntry(entry) {
    if (!entry) return
    entry.closed = true
    entry.buffered = null
    try {
      entry.pending?.destroy()
    } catch {
      // ignore
    }
    try {
      entry.req?.destroy()
    } catch {
      // ignore
    }
  }

  function handleFrame(frame) {
    switch (frame.type) {
      case FRAME.HELLO_OK: {
        const value = parseJson(frame.payload) ?? {}
        state.connected = true
        state.connecting = false
        state.connectedAt = Date.now()
        state.lastError = null
        reconnectDelay = RECONNECT_MIN_MS
        state.hostId = value.hostId ?? state.hostId
        log.info?.(`[dsh-access] 已连上 hub ${state.hubHost}:${state.hubPort} (hostId=${state.hostId})`)
        break
      }
      case FRAME.OPEN:
        void handleOpen(frame.streamId, frame.payload)
        break
      case FRAME.DATA: {
        const entry = active.get(frame.streamId)
        if (!entry) break
        if (entry.buffered) entry.buffered.push(frame.payload)
        else entry.req?.write(frame.payload)
        break
      }
      case FRAME.END: {
        const entry = active.get(frame.streamId)
        if (!entry) break
        if (entry.buffered) entry.ended = true
        else entry.req?.end()
        break
      }
      case FRAME.CLOSE: {
        const entry = active.get(frame.streamId)
        if (entry) {
          destroyEntry(entry)
          release(frame.streamId)
        }
        break
      }
      case FRAME.PING:
        sendRaw(encodeFrame(FRAME.PONG, 0, frame.payload))
        break
      default:
        break
    }
  }

  function scheduleReconnect() {
    if (disposed || !config || reconnectTimer) return
    const gen = generation
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (disposed || gen !== generation) return
      void connectInternal(config, gen)
    }, reconnectDelay)
    reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 2)
  }

  function onClose(reason) {
    state.connected = false
    state.connecting = false
    state.streams = 0
    for (const entry of active.values()) destroyEntry(entry)
    active.clear()
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
    if (reason) setError(reason)
    if (!disposed) scheduleReconnect()
  }

  async function connectInternal(options, gen = generation) {
    if (disposed || gen !== generation) return status()
    state.connecting = true
    state.hubHost = options.host
    state.hubPort = options.port
    state.name = options.name ?? state.name

    let current
    try {
      current = tcpConnect({ host: options.host, port: options.port }, () => {
        if (gen !== generation) return
        decoder = new FrameDecoder()
        current.write(encodeJsonFrame(FRAME.HELLO, 0, {
          token: options.token,
          hostId: state.hostId ?? (state.hostId = `h_${randomBytes(6).toString('hex')}`),
          name: state.name ?? 'dsh-access-host',
          version: '0.2.0',
        }))
        clearInterval(heartbeatTimer)
        heartbeatTimer = setInterval(() => {
          if (gen !== generation) return
          const stamp = Buffer.alloc(8)
          stamp.writeBigUInt64BE(BigInt(Date.now()))
          sendRaw(encodeFrame(FRAME.PING, 0, stamp))
        }, HEARTBEAT_MS)
      })
    } catch (error) {
      state.connecting = false
      setError(`连接失败: ${error.message}`)
      scheduleReconnect()
      return status()
    }
    socket = current

    current.on('data', chunk => {
      if (gen !== generation) return
      let frames
      try { frames = decoder.push(chunk) } catch (error) {
        setError(`解码失败: ${error.message}`)
        current.destroy()
        return
      }
      for (const frame of frames) handleFrame(frame)
    })
    current.on('error', error => {
      if (gen !== generation) return
      setError(`连接错误: ${error.message}`)
    })
    current.on('close', () => {
      if (gen !== generation) return
      if (socket === current) socket = null
      onClose(state.connected ? '连接已关闭' : undefined)
    })
    return status()
  }

  /** 主动连接 hub。 */
  function connect(options) {
    if (!options?.host || !options?.port) throw new Error('缺少 hub 地址')
    config = { host: options.host, port: Number(options.port), token: options.token, name: options.name }
    disposed = false
    clearTimeout(reconnectTimer)
    reconnectTimer = null

    // 同一个 hostId 只保留一条隧道：先收掉旧连接。否则 hub 会以 replaced 关闭旧连接，
    // 旧连接的 close 又触发自动重连，两条连接会互相顶替形成重连风暴。
    generation += 1
    const previous = socket
    socket = null
    if (previous && !previous.destroyed) {
      try { previous.destroy() } catch { /* ignore */ }
    }
    return connectInternal(config, generation)
  }

  /** 断开并停止重连。 */
  function disconnect() {
    disposed = true
    config = null
    generation += 1
    clearTimeout(reconnectTimer)
    clearInterval(heartbeatTimer)
    reconnectTimer = null
    heartbeatTimer = null
    socket?.destroy()
    socket = null
    state.connected = false
    state.connecting = false
    state.streams = 0
    for (const entry of active.values()) destroyEntry(entry)
    active.clear()
    return status()
  }

  function status() {
    return {
      connected: state.connected,
      connecting: state.connecting,
      hostId: state.hostId,
      hub: state.hubHost ? `${state.hubHost}:${state.hubPort}` : null,
      connectedAt: state.connectedAt,
      lastError: state.lastError,
      streams: state.streams,
    }
  }

  return { connect, disconnect, status }
}
