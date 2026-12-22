/**
 * dsh-access connector 的 Host 核心：设备接入的监听、配对与转发。
 *
 * 认证分两层（见 docs/实施计划.md M1「认证分层」）：
 *   1. 设备 ↔ connector：本模块自己签发的 HMAC cookie，是唯一的设备身份来源。
 *   2. connector ↔ 主监听：本模块替设备换取一张属于该设备 authority 的 owner
 *      cookie，转发时注入；device 永远拿不到它。
 *
 * M1 只做「完整模式」：转发到主监听，页面/`/api`/WS 全部透传。
 * 设备 = 全权（D12）；两档权限留到 M2 的路径 B。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createServer } from 'node:https'
import { URL } from 'node:url'

import { createSelfSignedCertificate } from './selfsigned.js'
import { entryTokenUrl } from './owner-token.js'

const COOKIE_NAME = 'dsh-access-device'
const PAIR_TTL_MS = 120_000
const PAIR_MAX_ATTEMPTS = 3
const COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** 生成 8 位一次性配对码（去掉易混字符）。 */
function createPairCode() {
  const bytes = randomBytes(8)
  let code = ''
  for (const byte of bytes) code += CODE_ALPHABET[byte % CODE_ALPHABET.length]
  return code
}

/** 常量时间比较两个等长字符串。 */
function safeEqual(a, b) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 解析 Cookie 头里的一个值。 */
function readCookie(header, name) {
  if (typeof header !== 'string') return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

/** 从 `set-cookie` 响应里取出 Cookie 头的值部分。 */
function cookieValueFromSetCookie(setCookie) {
  if (!setCookie) return undefined
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie
  return first.split(';')[0].trim()
}

/**
 * 创建接入服务。
 * @param ctx - 插件上下文（需要 webServer 与 connection）。
 * @returns 面向面板与路由的接口。
 */
export function createAccess(ctx, { log = console } = {}) {
  /** @type {{enabled: boolean, port: number, bindAddress: string, fingerprint: string|null, startedAt: number|null, cert: object|null}} */
  const state = {
    enabled: false,
    port: 7443,
    bindAddress: '',
    fingerprint: null,
    startedAt: null,
    cert: null,
  }

  /** deviceId -> { id, name, platform, createdAt, lastSeenAt, cookie, upstreamCookie } */
  const devices = new Map()
  /** code -> { code, expiresAt, attempts, used } */
  const pending = new Map()
  const cookieKey = randomBytes(32)
  let server = null

  /** 签发设备 cookie 值。 */
  function signDeviceCookie(deviceId, expiresAt) {
    const payload = `${deviceId}.${expiresAt}`
    const mac = createHmac('sha256', cookieKey).update(payload).digest('base64url')
    return `${payload}.${mac}`
  }

  /** 校验设备 cookie，返回设备记录或 undefined。 */
  function verifyDeviceCookie(value) {
    if (typeof value !== 'string') return undefined
    const parts = value.split('.')
    if (parts.length !== 3) return undefined
    const [deviceId, expiresAt, mac] = parts
    if (!safeEqual(signDeviceCookie(deviceId, expiresAt), value)) return undefined
    if (Number(expiresAt) < Date.now()) return undefined
    return devices.get(deviceId)
  }

  /** 取主监听的 origin（例如 http://127.0.0.1:57401）。 */
  function mainOrigin() {
    const webServer = ctx.get?.('webServer')
    if (!webServer?.getOrigin) throw new Error('webServer 不可用：没有主监听，无法提供接入入口')
    return webServer.getOrigin()
  }

  /**
   * 替设备换取一张归属其 authority 的 owner cookie。
   * 用进程 token 走一次本地 authorizeIndex 交换，Cookie 的 authority 才是设备看到的那个。
   */
  async function acquireUpstreamCookie(hostHeader, secure) {
    const scheme = secure ? 'https' : 'http'
    const publicBase = `${scheme}://${hostHeader}/`
    const tokenUrl = entryTokenUrl(ctx, publicBase)
    if (!tokenUrl) throw new Error('无法获取本机 owner token：无法换取上游凭证')
    const tokenized = new URL(tokenUrl)
    const origin = new URL(mainOrigin())

    const headers = { host: hostHeader, accept: 'text/html' }
    const response = await new Promise((resolve, reject) => {
      const req = httpRequest({
        protocol: origin.protocol,
        hostname: origin.hostname,
        port: origin.port || 80,
        path: `${tokenized.pathname}${tokenized.search}`,
        method: 'GET',
        headers,
      }, resolve)
      req.on('error', reject)
      req.end()
    })
    response.resume()
    const cookie = cookieValueFromSetCookie(response.headers['set-cookie'])
    if (!cookie) {
      throw new Error(`换取上游凭证失败：主监听返回 ${response.statusCode} 且没有 Set-Cookie`)
    }
    return cookie
  }

  /** 为设备建立上游会话并登记。 */
  async function pairDevice(hostHeader, secure, { name, platform } = {}) {
    const upstreamCookie = await acquireUpstreamCookie(hostHeader, secure)
    const id = randomBytes(9).toString('base64url')
    const record = {
      id,
      name: typeof name === 'string' && name.trim() !== '' ? name.trim().slice(0, 64) : '未命名设备',
      platform: typeof platform === 'string' ? platform.slice(0, 32) : 'unknown',
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      upstreamCookie,
    }
    devices.set(id, record)
    return record
  }

  /** 转发给主监听时使用的 Cookie 头：设备的上游会话 + 设备自己的标记（主监听不认识，会被忽略）。 */
  function upstreamCookieHeader(record) {
    return record.upstreamCookie
  }

  /** 把请求原样转发到主监听（保留 Host，含 upgrade）。 */
  function proxyRequest(req, res) {
    const device = verifyDeviceCookie(readCookie(req.headers.cookie, COOKIE_NAME))
    if (!device) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('未配对或凭证已失效，请重新扫码配对')
      return
    }
    device.lastSeenAt = Date.now()

    const origin = new URL(mainOrigin())
    const headers = { ...req.headers, host: req.headers.host ?? origin.host }
    delete headers[COOKIE_NAME]
    headers.cookie = upstreamCookieHeader(device)

    const upstream = httpRequest({
      protocol: origin.protocol,
      hostname: origin.hostname,
      port: origin.port || 80,
      path: req.url,
      method: req.method,
      headers,
    }, upstreamResponse => {
      if (upstreamResponse.statusCode === 401 || upstreamResponse.statusCode === 403) {
        // 上游会话过期：明确告知设备重新配对，别把 401 伪装成页面错误。
        log.warn?.('[dsh-access] 上游拒绝转发，设备会话可能已过期:', device.id)
      }
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
      upstreamResponse.pipe(res)
    })
    upstream.on('error', error => {
      log.error?.('[dsh-access] 转发失败:', error.message)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('网关无法连接主监听')
    })
    req.pipe(upstream)
  }

  /** 处理 upgrade：把 WebSocket 握手转发到主监听。 */
  function proxyUpgrade(req, socket, head) {
    const device = verifyDeviceCookie(readCookie(req.headers.cookie, COOKIE_NAME))
    if (!device) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\n\r\n')
      socket.destroy()
      return
    }
    device.lastSeenAt = Date.now()
    const origin = new URL(mainOrigin())
    const headers = { ...req.headers, host: req.headers.host ?? origin.host }
    delete headers[COOKIE_NAME]
    headers.cookie = upstreamCookieHeader(device)

    const upstream = httpRequest({
      protocol: origin.protocol,
      hostname: origin.hostname,
      port: origin.port || 80,
      path: req.url,
      method: req.method,
      headers,
    })
    upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 ${upstreamResponse.statusCode} ${upstreamResponse.statusMessage}`]
      for (let index = 0; index < upstreamResponse.rawHeaders.length; index += 2) {
        lines.push(`${upstreamResponse.rawHeaders[index]}: ${upstreamResponse.rawHeaders[index + 1]}`)
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (upstreamHead?.length) socket.write(upstreamHead)
      if (head?.length) upstreamSocket.write(head)
      upstreamSocket.pipe(socket).pipe(upstreamSocket)
    })
    upstream.on('response', response => {
      log.warn?.('[dsh-access] 上游拒绝 upgrade', response.statusCode)
      socket.write(`HTTP/1.1 ${response.statusCode} ${response.statusMessage}\r\nconnection: close\r\n\r\n`)
      socket.destroy()
    })
    upstream.on('error', error => {
      log.error?.('[dsh-access] upgrade 转发失败:', error.message)
      socket.destroy()
    })
    upstream.end()
  }

  /** 配对入口：带一次性码的设备首次访问。 */
  async function handlePair(req, res, url) {
    const code = (url.searchParams.get('code') ?? '').toUpperCase()
    const entry = pending.get(code)
    const host = req.headers.host ?? 'localhost'
    const secure = false

    if (!entry || entry.used || entry.expiresAt < Date.now()) {
      res.writeHead(410, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h1>配对码已失效</h1><p>回到 DSH 面板重新生成。</p>')
      return
    }
    entry.attempts += 1
    if (entry.attempts > PAIR_MAX_ATTEMPTS) {
      pending.delete(code)
      res.writeHead(429, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h1>尝试次数过多</h1><p>回到 DSH 面板重新生成配对码。</p>')
      return
    }

    let device
    try {
      device = await pairDevice(host, secure, {
        name: url.searchParams.get('name') ?? undefined,
        platform: url.searchParams.get('platform') ?? undefined,
      })
    } catch (error) {
      log.error?.('[dsh-access] 配对失败:', error.message)
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<h1>配对失败</h1><p>${error.message}</p>`)
      return
    }
    entry.used = true
    pending.delete(code)

    const expiresAt = Date.now() + COOKIE_TTL_MS
    const cookie = signDeviceCookie(device.id, expiresAt)
    res.writeHead(303, {
      'set-cookie': `${COOKIE_NAME}=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(COOKIE_TTL_MS / 1000)}${secure ? '; Secure' : ''}`,
      location: '/',
    })
    res.end()
  }

  /** 启动 HTTPS 监听。 */
  async function start({ port, bindAddress } = {}) {
    if (state.enabled) return status()
    const listenPort = Number.isInteger(port) ? port : state.port
    const listenAddress = bindAddress || state.bindAddress || '127.0.0.1'
    const cert = createSelfSignedCertificate({
      commonName: 'dsh-access.local',
      sans: ['dsh-access.local', 'localhost', '127.0.0.1', '::1', listenAddress],
    })

    server = createServer({ cert: cert.certPem, key: cert.keyPem }, (req, res) => {
      const url = new URL(req.url ?? '/', 'https://placeholder')
      if (url.pathname === '/dsh-access/pair') {
        void handlePair(req, res, url).catch(error => {
          log.error?.('[dsh-access] 配对处理异常:', error)
          if (!res.headersSent) res.writeHead(500)
          res.end()
        })
        return
      }
      proxyRequest(req, res)
    })
    server.on('upgrade', proxyUpgrade)

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(listenPort, listenAddress, () => {
        server.off('error', reject)
        resolve()
      })
    })

    state.enabled = true
    state.port = server.address().port
    state.bindAddress = listenAddress
    state.cert = cert
    state.fingerprint = cert.fingerprint256
    state.startedAt = Date.now()
    log.info?.(`[dsh-access] 监听已启动 https://${listenAddress}:${state.port}`)
    return status()
  }

  /** 停止监听。 */
  async function stop() {
    if (!server) return status()
    const closing = server
    server = null
    await new Promise(resolve => {
      closing.closeAllConnections?.()
      closing.close(() => resolve())
    })
    state.enabled = false
    state.startedAt = null
    state.fingerprint = null
    log.info?.('[dsh-access] 监听已停止')
    return status()
  }

  /** 面板需要的状态。 */
  function status() {
    return {
      enabled: state.enabled,
      port: state.port,
      bindAddress: state.bindAddress,
      fingerprint: state.fingerprint,
      startedAt: state.startedAt,
      paired: devices.size,
      devices: [...devices.values()].map(device => ({
        id: device.id,
        name: device.name,
        platform: device.platform,
        createdAt: device.createdAt,
        lastSeenAt: device.lastSeenAt,
      })),
    }
  }

  /** 签发一次性配对码（所有者面调用）。 */
  function pairStart({ name } = {}) {
    if (!state.enabled) throw new Error('监听未开启，先启用 DSH Access')
    const code = createPairCode()
    pending.set(code, { code, expiresAt: Date.now() + PAIR_TTL_MS, attempts: 0, used: false })
    const host = state.bindAddress
    const base = `https://${host.includes(':') ? `[${host}]` : host}:${state.port}`
    return {
      code,
      expiresAt: Date.now() + PAIR_TTL_MS,
      url: `${base}/dsh-access/pair?code=${code}${name ? `&name=${encodeURIComponent(name)}` : ''}`,
      fingerprint: state.fingerprint,
    }
  }

  /** 撤销设备：立即生效，不依赖 Connection 重启。 */
  function revoke(id) {
    const existed = devices.delete(id)
    return { revoked: existed }
  }

  /** 卸载/关闭时清理。 */
  function dispose() {
    pending.clear()
    devices.clear()
    return stop()
  }

  return {
    state,
    start,
    stop,
    status,
    pairStart,
    revoke,
    dispose,
    /** 供测试观察 */
    _devices: devices,
    _pending: pending,
  }
}

/** 设备 token 的哈希（配对码/日志里只出现哈希）。 */
export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}
