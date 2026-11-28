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

  /** 处理 hub 发来的 OPEN：转发到本地主监听。 */
  async function handleOpen(streamId, payload) {
    const request = parseJson(payload)
    if (!request) {
      sendJson(FRAME.CLOSE, streamId, { reason: 'bad-open' })
      return
    }
    state.streams += 1
    // 先登记再 await：hub 可能在我们换会话期间就发来 DATA/END，丢了会挂住 GET。
    const entry = { req: null, ended: false, buffered: [], closed: false }
    active.set(streamId, entry)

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
    for (const chunk of entry.buffered) upstream.write(chunk)
    entry.buffered = null
    if (entry.ended) upstream.end()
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
        if (entry.req) entry.req.write(frame.payload)
        else entry.buffered.push(frame.payload)
        break
      }
      case FRAME.END: {
        const entry = active.get(frame.streamId)
        if (!entry) break
        if (entry.req) entry.req.end()
        else entry.ended = true
        break
      }
      case FRAME.CLOSE: {
        const entry = active.get(frame.streamId)
        if (entry) {
          entry.closed = true
          entry.req?.destroy()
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
    if (disposed || !config) return
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connectInternal(config)
    }, reconnectDelay)
    reconnectDelay = Math.min(RECONNECT_MAX_MS, reconnectDelay * 2)
  }

  function onClose(reason) {
    state.connected = false
    state.connecting = false
    state.streams = 0
    active.clear()
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
    if (reason) setError(reason)
    if (!disposed) scheduleReconnect()
  }

  async function connectInternal(options) {
    if (disposed) return status()
    state.connecting = true
    state.hubHost = options.host
    state.hubPort = options.port
    state.name = options.name ?? state.name
    try {
      socket = tcpConnect({ host: options.host, port: options.port }, () => {
        decoder = new FrameDecoder()
        socket.write(encodeJsonFrame(FRAME.HELLO, 0, {
          token: options.token,
          hostId: state.hostId ?? (state.hostId = `h_${randomBytes(6).toString('hex')}`),
          name: state.name ?? 'dsh-access-host',
          version: '0.2.0',
        }))
        heartbeatTimer = setInterval(() => {
          const stamp = Buffer.alloc(8)
          stamp.writeBigUInt64BE(BigInt(Date.now()))
          sendRaw(encodeFrame(FRAME.PING, 0, stamp))
        }, HEARTBEAT_MS)
      })
      socket.on('data', chunk => {
        let frames
        try { frames = decoder.push(chunk) } catch (error) {
          setError(`解码失败: ${error.message}`)
          socket.destroy()
          return
        }
        for (const frame of frames) handleFrame(frame)
      })
      socket.on('error', error => setError(`连接错误: ${error.message}`))
      socket.on('close', () => onClose(state.connected ? '连接已关闭' : undefined))
    } catch (error) {
      state.connecting = false
      setError(`连接失败: ${error.message}`)
      scheduleReconnect()
    }
    return status()
  }

  /** 主动连接 hub。 */
  function connect(options) {
    if (!options?.host || !options?.port) throw new Error('缺少 hub 地址')
    config = { host: options.host, port: Number(options.port), token: options.token, name: options.name }
    disposed = false
    return connectInternal(config)
  }

  /** 断开并停止重连。 */
  function disconnect() {
    disposed = true
    config = null
    clearTimeout(reconnectTimer)
    clearInterval(heartbeatTimer)
    reconnectTimer = null
    heartbeatTimer = null
    socket?.destroy()
    socket = null
    state.connected = false
    state.connecting = false
    state.streams = 0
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
