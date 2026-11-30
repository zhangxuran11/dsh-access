/**
 * `/agent` 的 WebSocket 服务端入口：握手鉴权 → 101 → 把连接交给 TunnelServer。
 *
 * 握手阶段校验（失败一律 401 并断开，不进入 mux 协议）：
 * - `Authorization: Bearer <账户 token>`（由 AccountStore 按 sha256 查账户）
 * - `X-DSH-Host-Id` 符合 hostId 格式
 *
 * 注意：握手鉴权通过后 **HELLO 仍然必需**。HELLO 里的 hostId/name/version 才是
 * 权威登记信息，token 会在 HELLO 里再校验一次（且必须解析到同一个账户）；这样
 * WS 只是换了传输层，mux 协议（contracts/v1/mux-mvp.md）本身不变。
 */
import { STATUS_CODES } from 'node:http'

import { HOST_ID_PATTERN, safeEqual } from './protocol.js'
import { computeAcceptKey, isValidWebSocketKey, MAX_MESSAGE_BYTES, WsConnection } from './ws.js'

const BEARER_PATTERN = /^Bearer\s+(\S+)\s*$/i

/** 在裸 socket 上回一个最小 HTTP 响应并关闭（握手失败时用）。 */
function rejectHandshake(socket, status, message, extraHeaders = {}) {
  if (!socket || socket.destroyed) return
  const body = Buffer.from(message, 'utf8')
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? 'Error'}`,
    'content-type: text/plain; charset=utf-8',
    `content-length: ${body.byteLength}`,
    'cache-control: no-store',
    'connection: close',
  ]
  for (const [name, value] of Object.entries(extraHeaders)) lines.push(`${name}: ${value}`)
  lines.push('', '')
  try {
    socket.end(Buffer.concat([Buffer.from(lines.join('\r\n'), 'utf8'), body]))
  } catch {
    socket.destroy()
  }
  const timer = setTimeout(() => socket.destroy(), 1_000)
  timer.unref?.()
}

/** `connection` 头是逗号分隔的 token 列表。 */
function connectionTokens(value) {
  return String(value ?? '')
    .split(',')
    .map(token => token.trim().toLowerCase())
    .filter(Boolean)
}

/**
 * 校验 WebSocket 握手本身（与鉴权无关）。
 * @returns 合法的 `sec-websocket-key`；不合法返回 null。
 */
function validateHandshake(req) {
  if (req.method !== 'GET') return null
  if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket') return null
  if (!connectionTokens(req.headers.connection).includes('upgrade')) return null
  if (String(req.headers['sec-websocket-version'] ?? '').trim() !== '13') return null
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !isValidWebSocketKey(key)) return null
  return key.trim()
}

/**
 * 创建 `/agent` 的 upgrade 处理器。
 * @param {object} options
 * @param {import('./tunnel.js').TunnelServer} options.tunnel
 * @param {(token: string) => ({ accountId: string|null }|null)} [options.authenticate]
 *   按 Bearer token 找账户；返回 null 表示无效。优先于 `token`。
 * @param {string} [options.token] 旧式全局 agent token（未提供 authenticate 时使用）
 * @param {(message: string) => void} [options.log]
 * @param {number} [options.maxMessageBytes]
 * @returns {(req: import('node:http').IncomingMessage, socket: import('node:net').Socket, head: Buffer) => void}
 */
export function createAgentWsHandler({
  tunnel,
  authenticate,
  token,
  log = () => {},
  maxMessageBytes = MAX_MESSAGE_BYTES,
} = {}) {
  if (!tunnel) throw new Error('createAgentWsHandler 需要 tunnel')
  const expectedToken = token === undefined ? null : String(token)
  const check = typeof authenticate === 'function'
    ? authenticate
    : raw => (safeEqual(String(raw), expectedToken ?? '') ? { accountId: null } : null)

  return function handleAgentUpgrade(req, socket, head) {
    // 原始 socket 的错误必须自己吞掉，否则会以未捕获 'error' 结束进程。
    socket.on('error', () => socket.destroy())

    const key = validateHandshake(req)
    if (!key) {
      log('[ws] 拒绝 /agent：不是合法的 WebSocket 握手')
      return rejectHandshake(socket, 400, '400 需要合法的 WebSocket 握手')
    }

    const authorization = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    const bearer = BEARER_PATTERN.exec(authorization)?.[1]
    const auth = bearer ? check(bearer) : null
    if (!auth) {
      log('[ws] 拒绝 /agent：token 无效')
      return rejectHandshake(socket, 401, '401 agent token 无效')
    }

    const rawHostId = req.headers['x-dsh-host-id']
    const hostId = typeof rawHostId === 'string' ? rawHostId.trim() : ''
    if (!HOST_ID_PATTERN.test(hostId)) {
      log('[ws] 拒绝 /agent：X-DSH-Host-Id 非法')
      return rejectHandshake(socket, 401, '401 hostId 非法')
    }

    const acceptKey = computeAcceptKey(key)
    try {
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey}`,
        '',
        '',
      ].join('\r\n'))
    } catch {
      socket.destroy()
      return
    }

    const connection = new WsConnection(socket, { head, maxMessageBytes, log })
    log(`[ws] /agent 握手完成 hostId=${hostId}，等待 HELLO`)
    tunnel.accept(connection, {
      transport: 'ws',
      transportHostId: hostId,
      accountId: auth.accountId ?? null,
    })
  }
}
