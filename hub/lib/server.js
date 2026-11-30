/**
 * 客户端 HTTP 服务：登录、主机列表、/h/<hostId>/* 反向代理、/agent WSS。
 * MVP 只做单账号；TLS 由 hub 自己终止（HUB_TLS_CERT/HUB_TLS_KEY），
 * 也可由外层反代终止后回源 HTTP（见 contracts/v1/mux-mvp.md）。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer as createHttpServerNode, STATUS_CODES } from 'node:http'
import { createServer as createHttpsServerNode } from 'node:https'

import { createAgentWsHandler } from './agent-ws.js'
import { TunnelServer } from './tunnel.js'

export const DEFAULT_PASSWORD = 'dsh-dev'
export const DEFAULT_AGENT_TOKEN = 'dev-agent-token'
export const DEFAULT_HTTP_PORT = 8787
export const DEFAULT_TUNNEL_PORT = 8788

const SESSION_COOKIE = 'hub_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const SESSION_MAX_AGE_SEC = Math.floor(SESSION_TTL_MS / 1000)
const LOGIN_BODY_LIMIT = 8 * 1024

const THEME = `
  :root { color-scheme: light dark; --bg:#0b1020; --card:#141b31; --line:#27304a; --fg:#e8ecf7; --muted:#94a0bd; --accent:#7c9cff; --danger:#ff8d8d; }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
    font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
    background:radial-gradient(1200px 600px at 50% -20%,#1b2a55 0%,var(--bg) 55%); color:var(--fg); }
  main { width:min(680px,100%); background:var(--card); border:1px solid var(--line); border-radius:16px; padding:28px; box-shadow:0 18px 60px rgba(0,0,0,.35); }
  main.narrow { width:min(400px,100%); }
  h1 { margin:0 0 8px; font-size:1.45rem; }
  p { line-height:1.6; }
  .sub,.empty { color:var(--muted); }
  .eyebrow { margin:0 0 6px; color:var(--accent); font-size:.78rem; letter-spacing:.12em; text-transform:uppercase; }
  .alert { color:var(--danger); background:rgba(255,141,141,.1); border:1px solid rgba(255,141,141,.35); border-radius:8px; padding:8px 10px; }
  form { display:grid; gap:10px; margin-top:18px; }
  label { font-size:.9rem; color:var(--muted); }
  input { width:100%; padding:11px 12px; border-radius:8px; border:1px solid var(--line); background:#0e1528; color:var(--fg); font-size:1rem; }
  button,.button { display:inline-block; margin-top:8px; padding:10px 16px; border:1px solid transparent; border-radius:8px;
    background:var(--accent); color:#08122b; font-weight:600; font-size:.95rem; text-decoration:none; cursor:pointer; }
  button:hover,.button:hover { filter:brightness(1.08); }
  .button.ghost { background:transparent; color:var(--fg); border-color:var(--line); }
  .top { display:flex; align-items:center; justify-content:space-between; gap:12px; }
  .hosts { list-style:none; margin:20px 0 0; padding:0; display:grid; gap:10px; }
  .host { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px; border:1px solid var(--line); border-radius:10px; background:#101830; }
  .host-name { font-weight:600; margin-bottom:4px; }
  .host-meta { display:flex; flex-wrap:wrap; gap:6px 12px; color:var(--muted); font-size:.85rem; }
  code { background:#0a1020; border:1px solid var(--line); border-radius:6px; padding:1px 6px; }
  .empty { margin:22px 0 4px; padding:18px; border:1px dashed var(--line); border-radius:10px; text-align:center; }
`

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char])
}

function page(title, body) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · DSH Access</title>
<style>${THEME}</style>
</head>
<body>
${body}
</body>
</html>`
}

function loginPage(error) {
  return page('登录', `
<main class="narrow">
  <p class="eyebrow">DSH Access</p>
  <h1>登录 Hub</h1>
  <p class="sub">输入访问密码，查看并打开已连接的主机。</p>
  ${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/login">
    <label for="password">访问密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
    <button type="submit">登录</button>
  </form>
</main>`)
}

function unauthorizedPage() {
  return page('需要登录', `
<main class="narrow">
  <h1>需要登录</h1>
  <p class="sub">这个页面只对已登录的访问者开放。</p>
  <a class="button" href="/login">去登录</a>
</main>`)
}

function hostsPage(hosts) {
  // 首屏用服务端渲染（无 JS 也能看，且便于测试断言），JS 之后按 /api/hosts 热更新。
  const initialItems = hosts.map(host => `
    <li class="host">
      <div>
        <div class="host-name">${escapeHtml(host.name || host.hostId)}</div>
        <div class="host-meta">
          <code>${escapeHtml(host.hostId)}</code>
          <span>连接于 ${escapeHtml(host.connectedAt)}</span>
        </div>
      </div>
      <a class="button" href="/h/${encodeURIComponent(host.hostId)}/" target="_blank" rel="noopener">打开</a>
    </li>`).join('')

  const content = `
  <div class="top">
    <div>
      <p class="eyebrow">DSH Access</p>
      <h1>在线主机</h1>
      <p class="sub" id="summary">共 ${hosts.length} 台在线。</p>
    </div>
    <div class="actions">
      <button class="button ghost" id="refresh" type="button">刷新</button>
      <a class="button ghost" href="/logout">退出</a>
    </div>
  </div>
  <ul class="hosts" id="hosts">${initialItems}</ul>
  <p class="empty" id="empty" hidden>当前没有在线主机。请先启动 connector，并让它连接到 hub。</p>
  <script>
    const list = document.getElementById('hosts')
    const empty = document.getElementById('empty')
    const summary = document.getElementById('summary')

    /** 把一台主机渲染成卡片；全部用 textContent，避免注入。 */
    function card(host) {
      const li = document.createElement('li')
      li.className = 'host'

      const left = document.createElement('div')
      const name = document.createElement('div')
      name.className = 'host-name'
      name.textContent = host.name || host.hostId
      const meta = document.createElement('div')
      meta.className = 'host-meta'
      const code = document.createElement('code')
      code.textContent = host.hostId
      const when = document.createElement('span')
      when.textContent = '连接于 ' + new Date(host.connectedAt).toLocaleString()
      meta.append(code, when)
      left.append(name, meta)

      const open = document.createElement('a')
      open.className = 'button'
      open.href = '/h/' + encodeURIComponent(host.hostId) + '/'
      open.textContent = '打开'
      open.target = '_blank'
      open.rel = 'noopener'

      li.append(left, open)
      return li
    }

    function render(hosts) {
      summary.textContent = '共 ' + hosts.length + ' 台在线。'
      empty.hidden = hosts.length > 0
      list.replaceChildren(...hosts.map(card))
    }

    /** 拉一次 /api/hosts；401 说明会话过期，回登录页。 */
    async function refresh() {
      try {
        const res = await fetch('/api/hosts', { headers: { accept: 'application/json' } })
        if (res.status === 401) { location.href = '/login'; return }
        const data = await res.json()
        render(Array.isArray(data.hosts) ? data.hosts : [])
      } catch {
        summary.textContent = '刷新失败，稍后自动重试。'
      }
    }

    document.getElementById('refresh').addEventListener('click', refresh)
    refresh()
    setInterval(refresh, 5000)
  </script>`

  return page('在线主机', `<main>${content}</main>`)
}

function sendHtml(res, status, body) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(JSON.stringify(payload))
}

function sendText(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  })
  res.end(body)
}

function redirect(res, location, status = 303) {
  res.writeHead(status, { location, 'cache-control': 'no-store' })
  res.end()
}

function splitUrl(rawUrl) {
  const raw = rawUrl || '/'
  if (/^https?:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      return { pathname: url.pathname || '/', search: url.search }
    } catch {
      return { pathname: '/', search: '' }
    }
  }
  const queryIndex = raw.indexOf('?')
  if (queryIndex < 0) return { pathname: raw || '/', search: '' }
  return { pathname: raw.slice(0, queryIndex) || '/', search: raw.slice(queryIndex) }
}

function readCookie(req, name) {
  const header = req.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return null
}

function signSession(secret, issuedAt = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ iat: issuedAt }), 'utf8').toString('base64url')
  const signature = createHmac('sha256', secret).update(payload).digest('base64url')
  return `v1.${payload}.${signature}`
}

function verifySession(secret, value) {
  if (typeof value !== 'string') return false
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return false
  try {
    const expected = createHmac('sha256', secret).update(parts[1]).digest()
    const given = Buffer.from(parts[2], 'base64url')
    if (given.byteLength !== expected.byteLength || !timingSafeEqual(given, expected)) return false
    const data = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!Number.isFinite(data?.iat)) return false
    const age = Date.now() - data.iat
    return age >= -60_000 && age <= SESSION_TTL_MS
  } catch {
    return false
  }
}

function safeStringEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8')
  const b = Buffer.from(String(right), 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let settled = false
    let size = 0
    const chunks = []
    const cleanup = () => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
    }
    const fail = error => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onData = chunk => {
      size += chunk.byteLength
      if (size > limit) {
        req.resume()
        const error = new Error('请求体过大')
        error.code = 'ERR_BODY_TOO_LARGE'
        fail(error)
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    const onError = error => fail(error)
    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

function sanitizeLogValue(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]/g, ' ')
}

/** 对 upgrade 请求回一个普通 HTTP 响应并关闭（未登录 / host 不在线 / 路径不对）。 */
function rejectUpgrade(socket, status, message) {
  if (!socket || socket.destroyed) return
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
  // 客户端不读响应时兜底关闭，避免 fd 泄漏。
  const timer = setTimeout(() => socket.destroy(), 1_000)
  timer.unref?.()
}

/** 客户端 HTTP(S) 服务；测试可直接 listen(0)。 */
export function createHttpServer({
  password = DEFAULT_PASSWORD,
  agentToken = DEFAULT_AGENT_TOKEN,
  secret = randomBytes(32),
  tunnel,
  tls = null,
  log = console.log,
} = {}) {
  if (!tunnel) throw new Error('createHttpServer 需要 tunnel')
  if (tls && (!tls.cert || !tls.key)) {
    throw new Error('tls 需要同时提供 cert 与 key（PEM 文本）')
  }
  const secretKey = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), 'utf8')
  const expectedPassword = String(password)
  const writeLog = typeof log === 'function' ? log : console.log
  const handleAgentUpgrade = createAgentWsHandler({ tunnel, token: agentToken, log: writeLog })

  const isAuthed = req => verifySession(secretKey, readCookie(req, SESSION_COOKIE))

  /** 唯一的会话 cookie 构造点：浏览器登录与 JSON API 登录共用。 */
  function sessionCookieHeader() {
    return `${SESSION_COOKIE}=${signSession(secretKey)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}`
  }

  async function handleLogin(req, res) {
    if (req.method === 'GET') {
      if (isAuthed(req)) return redirect(res, '/hosts')
      return sendHtml(res, 200, loginPage())
    }
    if (req.method !== 'POST') {
      return sendText(res, 405, '405 Method Not Allowed', { allow: 'GET, POST' })
    }

    let body
    try {
      body = await readBody(req, LOGIN_BODY_LIMIT)
    } catch (error) {
      if (error.code === 'ERR_BODY_TOO_LARGE') return sendText(res, 413, '413 请求体过大')
      throw error
    }

    const form = new URLSearchParams(body)
    const passwordInput = form.get('password') ?? ''
    if (!safeStringEqual(passwordInput, expectedPassword)) {
      return sendHtml(res, 401, loginPage('密码不正确，请重试。'))
    }

    res.writeHead(303, {
      location: '/hosts',
      'set-cookie': sessionCookieHeader(),
      'cache-control': 'no-store',
    })
    res.end()
  }

  /**
   * 原生客户端用：POST /api/login，JSON { password }，不产生 3xx。
   * 成功 200 { ok:true } + Set-Cookie；密码错误 401 { ok:false, error:'bad_password' }。
   */
  async function handleApiLogin(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' })
    }

    let body
    try {
      body = await readBody(req, LOGIN_BODY_LIMIT)
    } catch (error) {
      if (error.code === 'ERR_BODY_TOO_LARGE') {
        return sendJson(res, 413, { ok: false, error: 'body_too_large' })
      }
      throw error
    }

    let input
    try {
      input = JSON.parse(body)
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid_json' })
    }

    const passwordInput = typeof input?.password === 'string' ? input.password : ''
    if (!safeStringEqual(passwordInput, expectedPassword)) {
      return sendJson(res, 401, { ok: false, error: 'bad_password' })
    }

    return sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookieHeader() })
  }

  /** 退出：清掉会话 cookie 回登录页。 */
  function handleLogout(req, res) {
    res.writeHead(303, {
      location: '/login',
      'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      'cache-control': 'no-store',
    })
    res.end()
  }

  function handleHosts(req, res) {
    if (!isAuthed(req)) return sendHtml(res, 401, unauthorizedPage())
    return sendHtml(res, 200, hostsPage(tunnel.listHosts()))
  }

  /** 原生客户端用：GET /api/hosts，返回 { hosts: [{ hostId, name, connectedAt }] }。 */
  function handleApiHosts(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' })
    }
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'unauthorized' })
    return sendJson(res, 200, { hosts: tunnel.listHosts() })
  }

  function handleProxy(req, res, match, search) {
    if (!isAuthed(req)) return sendText(res, 401, '401 未登录：请先访问 /login')

    let hostId
    try {
      hostId = decodeURIComponent(match[1])
    } catch {
      return sendText(res, 400, '400 主机 ID 非法')
    }
    const path = `${match[2] || '/'}${search}`
    if (!tunnel.hasHost(hostId)) {
      writeLog(`[proxy] ${req.method} ${sanitizeLogValue(path)} -> ${hostId} 502 0B`)
      return sendText(res, 502, `502 主机不在线：${hostId}`)
    }

    try {
      const stream = tunnel.openStream(hostId, req, res, {
        path,
        onDone: info => writeLog(
          `[proxy] ${info.method} ${sanitizeLogValue(info.path)} -> ${info.hostId} ${info.status} ${info.bytes}B`,
        ),
      })
      if (!stream && !res.headersSent) {
        writeLog(`[proxy] ${req.method} ${sanitizeLogValue(path)} -> ${hostId} 502 0B`)
        sendText(res, 502, '502 主机不在线')
      }
    } catch (error) {
      writeLog(`[proxy] 开流失败 hostId=${hostId}: ${error.message}`)
      if (!res.headersSent) {
        writeLog(`[proxy] ${req.method} ${sanitizeLogValue(path)} -> ${hostId} 502 0B`)
        sendText(res, 502, '502 代理失败')
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  }

  /** 浏览器 Upgrade（WebSocket 握手）：鉴权后交给 tunnel 开 upgrade 流。 */
  function handleUpgrade(req, socket, head) {
    // 原始 socket 的错误必须自己吞掉，否则会以未捕获 'error' 结束进程。
    socket.on('error', () => socket.destroy())

    const { pathname, search } = splitUrl(req.url)
    const match = /^\/h\/([^/]+)(\/.*)?$/.exec(pathname)
    if (!match) return rejectUpgrade(socket, 404, '404 未找到')
    if (!isAuthed(req)) return rejectUpgrade(socket, 401, '401 未登录：请先访问 /login')

    let hostId
    try {
      hostId = decodeURIComponent(match[1])
    } catch {
      return rejectUpgrade(socket, 400, '400 主机 ID 非法')
    }
    const path = `${match[2] || '/'}${search}`
    if (!tunnel.hasHost(hostId)) {
      writeLog(`[proxy] WS ${sanitizeLogValue(path)} -> ${hostId} 502 0B`)
      return rejectUpgrade(socket, 502, `502 主机不在线：${hostId}`)
    }

    try {
      const stream = tunnel.openUpgradeStream(hostId, req, socket, head, {
        path,
        onDone: info => writeLog(
          `[proxy] WS ${sanitizeLogValue(info.path)} -> ${info.hostId} ${info.status} ${info.bytes}B`,
        ),
      })
      if (!stream) rejectUpgrade(socket, 502, '502 主机不在线')
    } catch (error) {
      writeLog(`[proxy] WS 开流失败 hostId=${hostId}: ${error.message}`)
      rejectUpgrade(socket, 500, '500 代理失败')
    }
  }

  async function handleRequest(req, res) {
    const { pathname, search } = splitUrl(req.url)

    if (pathname === '/login') return handleLogin(req, res)
    if (pathname === '/logout') return handleLogout(req, res)
    if (pathname === '/api/login' || pathname === '/api/login/') return handleApiLogin(req, res)
    if (pathname === '/' || pathname === '') {
      return redirect(res, isAuthed(req) ? '/hosts' : '/login')
    }
    if (pathname === '/hosts' || pathname === '/hosts/') return handleHosts(req, res)
    if (pathname === '/api/hosts' || pathname === '/api/hosts/') return handleApiHosts(req, res)
    if (pathname === '/favicon.ico') {
      res.writeHead(204, { 'cache-control': 'no-store' })
      return res.end()
    }
    // /agent 只接受 WebSocket upgrade；普通 GET 明确回 426，避免被当成 404。
    // 注意不要回 `Connection: Upgrade`：这不是真正的升级，标了会让连接池
    // 误判复用状态，下一个请求反而收到 400。
    if (pathname === '/agent' || pathname === '/agent/') {
      return sendText(res, 426, '426 需要 WebSocket 升级：/agent 是 connector 的 WSS 通道', {
        upgrade: 'websocket',
      })
    }

    const match = /^\/h\/([^/]+)(\/.*)?$/.exec(pathname)
    if (match) return handleProxy(req, res, match, search)

    return sendText(res, 404, '404 未找到')
  }

  const requestHandler = (req, res) => {
    handleRequest(req, res).catch(error => {
      writeLog(`[http] 请求处理失败: ${error.stack ?? error.message}`)
      if (!res.headersSent) sendText(res, 500, '500 服务器内部错误')
      else if (!res.writableEnded) res.destroy()
    })
  }

  // HUB_TLS_CERT + HUB_TLS_KEY 同时存在时由 hub 直接终止 TLS；否则保持明文
  // HTTP（交给外层反代终止，或本机开发）。两条路走同一套路由与 /agent。
  const server = tls?.cert && tls?.key
    ? createHttpsServerNode({ cert: tls.cert, key: tls.key }, requestHandler)
    : createHttpServerNode(requestHandler)

  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })
  server.on('upgrade', (req, socket, head) => {
    const { pathname } = splitUrl(req.url)
    if (pathname === '/agent' || pathname === '/agent/') {
      return handleAgentUpgrade(req, socket, head)
    }
    handleUpgrade(req, socket, head)
  })
  server.on('error', error => writeLog(`[http] 服务错误: ${error.message}`))
  return server
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(server.address())
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  })
}

function closeHttpServer(server) {
  return new Promise(resolve => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections?.()
    server.closeIdleConnections?.()
  })
}

/**
 * 组合 tunnel + HTTP(S)；start() 返回实际端口（支持 0）。
 *
 * `tls: { cert, key }`（PEM 文本）存在时用 node:https 建 server，否则 node:http。
 * `start({ tunnelPort: null })` 表示不监听 TCP 隧道端口：生产只需要 443 上的
 * `/agent` WSS，TCP 仅用于本地/兼容测试。
 */
export function createHub({
  password = DEFAULT_PASSWORD,
  agentToken = DEFAULT_AGENT_TOKEN,
  secret = randomBytes(32),
  log = console.log,
  openTimeoutMs,
  tls = null,
} = {}) {
  const tunnel = new TunnelServer({ token: agentToken, log, openTimeoutMs })
  const httpServer = createHttpServer({ password, agentToken, secret, tunnel, tls, log })
  const protocol = tls?.cert && tls?.key ? 'https' : 'http'
  let started = false

  return {
    httpServer,
    tunnel,
    protocol,
    listHosts: () => tunnel.listHosts(),
    async start({ httpPort = DEFAULT_HTTP_PORT, tunnelPort = DEFAULT_TUNNEL_PORT, host = '0.0.0.0' } = {}) {
      if (started) throw new Error('hub 已经启动')
      // tunnelPort === null / false：不监听裸 TCP；0 交给系统分配（测试用）。
      const listenTcp = tunnelPort !== null && tunnelPort !== false
      const tunnelAddress = listenTcp ? await tunnel.listen(tunnelPort, host) : null
      try {
        const httpAddress = await listenServer(httpServer, httpPort, host)
        started = true
        return {
          host,
          protocol,
          httpPort: httpAddress.port,
          tunnelPort: tunnelAddress ? tunnelAddress.port : null,
        }
      } catch (error) {
        await tunnel.close()
        throw error
      }
    },
    async stop() {
      if (!started) return
      started = false
      await Promise.all([
        closeHttpServer(httpServer),
        tunnel.close(),
      ])
    },
  }
}
