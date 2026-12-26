/**
 * connector → hub 的出站隧道。
 *
 * 连接由本端发起（Host 不监听公网端口），承载 hub 转来的 HTTP 流：
 * OPEN → 转发到本地主监听 → OPEN_OK/DATA/END。协议见 contracts/v1/mux-mvp.md。
 *
 * 传输层是 WebSocket（生产 `wss://<hub>/agent`，本机可用 `ws://`）：
 * - 握手头带 `Authorization: Bearer <token>` 与 `X-DSH-Host-Id`；
 * - 每条二进制消息恰好是一个 mux 帧（9 字节头 + payload）；
 * - 二进制消息上限与 hub 一致：1 MiB mux payload + 9 字节头。
 * 应用层心跳（mux PING/PONG）保留：浏览器 WebSocket API 不暴露 ping/pong。
 */
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { URL } from 'node:url'

import { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME, parseJson } from './mux.js'
import { entryTokenUrl } from './owner-token.js'
import { OwnerCookieCache, parseOwnerCookie } from './owner-session.js'

const RECONNECT_MIN_MS = 1_000
const RECONNECT_MAX_MS = 30_000
const HEARTBEAT_MS = 25_000
/** WebSocket.OPEN（不依赖实现类上的静态常量）。 */
const WS_OPEN = 1

/**
 * 显式 `secure` 优先；否则从 host 的 scheme 或端口推断（443 → wss）。
 * @param {{host?: string, port?: number, secure?: boolean}} options
 * @returns {boolean}
 */
export function resolveSecure({ host, port, secure } = {}) {
  if (typeof secure === 'boolean') return secure
  const raw = String(host ?? '').trim().toLowerCase()
  if (/^(wss|https):\/\//.test(raw)) return true
  if (/^(ws|http):\/\//.test(raw)) return false
  return Number(port) === 443
}

/**
 * 由 hub 配置推导 `/agent` 的 WebSocket URL。
 *
 * `host` 可以只写主机名，也容忍带 `ws://` / `wss://` / `http://` / `https://`
 * 前缀（便于从浏览器地址栏直接粘贴）；端口以 `port` 参数为准。
 *
 * @param {{host: string, port: number, secure?: boolean}} options
 * @returns {URL}
 */
export function buildAgentUrl({ host, port, secure } = {}) {
  let hostname = String(host ?? '').trim()
  const scheme = /^(wss?|https?):\/\//i.exec(hostname)
  if (scheme) {
    hostname = hostname.slice(scheme[0].length)
    const slash = hostname.indexOf('/')
    if (slash >= 0) hostname = hostname.slice(0, slash)
  }
  hostname = hostname.replace(/\/+$/, '')
  // 容忍 host 里误带端口（`example.com:8443`）：端口统一以参数为准。
  if (/^\[[^\]]+\]/.test(hostname)) {
    hostname = hostname.replace(/^(\[[^\]]+\])(?::\d+)?$/, '$1')
  } else if ((hostname.match(/:/g) ?? []).length === 1) {
    hostname = hostname.replace(/:\d+$/, '')
  }
  if (hostname === '') throw new Error('缺少 hub host')

  const portNumber = Number(port)
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    throw new Error(`hub 端口非法: ${port}`)
  }

  // IPv6 字面量需要方括号（host 不带端口）。
  const hostPart = hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname
  const isSecure = resolveSecure({ host, port: portNumber, secure })
  return new URL(`${isSecure ? 'wss' : 'ws'}://${hostPart}:${portNumber}/agent`)
}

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
    secure: false,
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

  /**
   * 用 launch token 交换一张新的 owner cookie。
   *
   * 只在缓存未命中或收到 401 后调用。DSH 0.3 的每次 token 交换都会记成一条新的
   * 浏览器登录并重写整份凭据 journal；逐请求交换会把 journal 撑大、交换越来越慢，
   * 远端页面加载因此超时。
   */
  async function exchangeOwnerCookie(origin) {
    const tokenUrl = entryTokenUrl(ctx, origin)
    if (!tokenUrl) throw new Error('无法获取本机 owner token')
    const tokenized = new URL(tokenUrl)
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
    const parsed = parseOwnerCookie(setCookie[0])
    if (!parsed) throw new Error('本机会话换取失败: 没有 Cookie')
    return parsed
  }

  /** 按 origin 复用 owner cookie；并发请求共享同一次交换。 */
  const ownerCookies = new OwnerCookieCache(exchangeOwnerCookie)

  /** 为本机取一张可用的 owner cookie（hub 侧用户由 hub 认证，这里只代表本机身份）。 */
  async function localOwnerCookie() {
    return ownerCookies.get(localOrigin())
  }

  /** 发送一个 mux 帧：每帧一条二进制消息。 */
  function sendRaw(frame) {
    const ws = socket
    if (!ws || ws.readyState !== WS_OPEN) return false
    try {
      ws.send(frame)
      return true
    } catch {
      return false
    }
  }

  function sendJson(type, streamId, value) {
    sendRaw(encodeJsonFrame(type, streamId, value))
  }

  /**
   * 发送 DATA：按 1 MiB payload 上限切分，每个 mux 帧一条 WS 二进制消息。
   * 本地 HTTP 的单个 data 事件可能大于 1 MiB（例如大响应体一次 flush），
   * 不切分会让 encodeFrame 抛错。
   */
  function sendData(streamId, chunk) {
    if (!chunk || chunk.byteLength === 0) return true
    for (let offset = 0; offset < chunk.byteLength; offset += 1024 * 1024) {
      const part = chunk.subarray(offset, Math.min(offset + 1024 * 1024, chunk.byteLength))
      if (!sendRaw(encodeFrame(FRAME.DATA, streamId, part))) return false
    }
    return true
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
      // 缓存的 cookie 被拒绝（撤销、密钥轮换）：丢弃它，下一条请求重新交换。
      if (response.statusCode === 401) ownerCookies.invalidate(target.origin)
      sendJson(FRAME.OPEN_OK, streamId, {
        status: response.statusCode ?? 502,
        headers: stripHopByHop(response.headers),
      })
      response.on('data', chunk => sendData(streamId, chunk))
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
        sendData(streamId, upstreamHead)
      }
      // 握手期间浏览器/hub 早到的字节（含 hub 的 head）在这里补发。
      flushBuffered(entry, upstreamSocket)

      upstreamSocket.on('data', chunk => {
        if (!entry.closed) sendData(streamId, chunk)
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
      if (response.statusCode === 401) ownerCookies.invalidate(target.origin)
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

  /** 把一条 WS 二进制消息（一个 mux 帧）喂给解码器。 */
  function feed(chunk) {
    let frames
    try {
      frames = decoder.push(chunk)
    } catch (error) {
      setError(`解码失败: ${error.message}`)
      try { socket?.close() } catch { /* ignore */ }
      return
    }
    for (const frame of frames) handleFrame(frame)
  }

  /** 从 WebSocket message 事件里取出二进制字节。 */
  function messageBytes(event, gen) {
    const data = event?.data
    if (typeof data === 'string') return // 协议只用二进制消息
    if (data instanceof ArrayBuffer) return feed(Buffer.from(data))
    if (ArrayBuffer.isView(data)) return feed(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    if (typeof data?.arrayBuffer === 'function') {
      // 兜底：某些实现 binaryType 仍是 Blob。
      void data.arrayBuffer().then(buffer => {
        if (gen === generation) feed(Buffer.from(buffer))
      }, () => {})
    }
  }

  async function connectInternal(options, gen = generation) {
    if (disposed || gen !== generation) return status()
    state.connecting = true

    let url
    try {
      url = buildAgentUrl(options)
    } catch (error) {
      state.connecting = false
      setError(`hub 地址非法: ${error.message}`)
      scheduleReconnect()
      return status()
    }
    state.hubHost = url.hostname.replace(/^\[|\]$/g, '')
    state.hubPort = Number(url.port || (url.protocol === 'wss:' ? 443 : 80))
    state.secure = url.protocol === 'wss:'
    state.name = options.name ?? state.name

    const hostId = state.hostId ?? (state.hostId = `h_${randomBytes(6).toString('hex')}`)
    const WebSocketImpl = globalThis.WebSocket
    let current
    try {
      if (typeof WebSocketImpl !== 'function') throw new Error('当前 Node 没有全局 WebSocket（需要 Node >= 22）')
      // Node 的 WebSocket 把第二个参数识别为 options（含自定义握手头）。
      // 实测 Node 22.23：`new WebSocket(url, undefined, {headers})` 会被忽略，
      // 必须把 options 作为第二个参数传，否则 Authorization 不会出现在握手请求里。
      current = new WebSocketImpl(url.href, {
        headers: {
          authorization: `Bearer ${options.token}`,
          'x-dsh-host-id': hostId,
        },
      })
    } catch (error) {
      state.connecting = false
      setError(`创建 WebSocket 失败: ${error.message}`)
      scheduleReconnect()
      return status()
    }

    socket = current
    current.binaryType = 'arraybuffer'
    decoder = new FrameDecoder()

    current.addEventListener('open', () => {
      if (gen !== generation) return
      sendRaw(encodeJsonFrame(FRAME.HELLO, 0, {
        token: options.token,
        hostId,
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
    current.addEventListener('message', event => {
      if (gen !== generation) return
      messageBytes(event, gen)
    })
    current.addEventListener('error', event => {
      if (gen !== generation) return
      const message = event?.message ?? event?.error?.message ?? 'WebSocket 错误'
      setError(`连接错误: ${message}`)
    })
    current.addEventListener('close', event => {
      if (gen !== generation) return
      if (socket === current) socket = null
      const detail = event?.reason ? `: ${event.reason}` : ''
      onClose(state.connected ? `连接已关闭${detail}` : undefined)
    })
    return status()
  }

  /** 主动连接 hub。 */
  function connect(options) {
    if (!options?.host || !options?.port) throw new Error('缺少 hub 地址')
    config = {
      host: options.host,
      port: Number(options.port),
      token: options.token,
      name: options.name,
      secure: typeof options.secure === 'boolean' ? options.secure : undefined,
    }
    disposed = false
    clearTimeout(reconnectTimer)
    reconnectTimer = null

    // 同一个 hostId 只保留一条隧道：先收掉旧连接。否则 hub 会以 replaced 关闭旧连接，
    // 旧连接的 close 又触发自动重连，两条连接会互相顶替形成重连风暴。
    generation += 1
    const previous = socket
    socket = null
    if (previous) {
      try { previous.close() } catch { /* ignore */ }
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
    try { socket?.close() } catch { /* ignore */ }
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
      secure: state.secure,
      connectedAt: state.connectedAt,
      lastError: state.lastError,
      streams: state.streams,
    }
  }

  return { connect, disconnect, status }
}
