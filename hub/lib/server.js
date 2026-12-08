/**
 * 客户端 HTTP 服务：注册/登录、账户页、主机列表、/h/<hostId>/* 反向代理、/agent WSS。
 *
 * 账户体系见 accounts.js：
 * - 会话 cookie 仍是 HMAC 签名（`HUB_SECRET`），payload 带 accountId；
 * - `/agent` 用账户连接 token（或兼容旧 HUB_AGENT_TOKEN）鉴权；
 * - 主机按账户隔离：列表只返回本账户主机，跨账户 /h/ 返回 403。
 *
 * TLS 由 hub 自己终止（HUB_TLS_CERT/HUB_TLS_KEY），也可由外层反代终止后回源
 * HTTP（见 contracts/v1/mux-mvp.md）。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { createServer as createHttpServerNode, STATUS_CODES } from 'node:http'
import { createServer as createHttpsServerNode } from 'node:https'
import { join } from 'node:path'

import {
  AccountStore,
  PASSWORD_MIN_LENGTH,
  TOKEN_NAME_MAX,
  USERNAME_PATTERN,
} from './accounts.js'
import { createAgentWsHandler } from './agent-ws.js'
import { TunnelServer } from './tunnel.js'

export const DEFAULT_PASSWORD = 'dsh-dev'
export const DEFAULT_AGENT_TOKEN = 'dev-agent-token'
export const DEFAULT_USERNAME = 'admin'
export const DEFAULT_HTTP_PORT = 8787
export const DEFAULT_TUNNEL_PORT = 8788

const SESSION_COOKIE = 'hub_session'
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
const SESSION_MAX_AGE_SEC = Math.floor(SESSION_TTL_MS / 1000)
const LOGIN_BODY_LIMIT = 8 * 1024
const TOKEN_BODY_LIMIT = 4 * 1024

const THEME = `
  :root { color-scheme: light dark; --bg:#0b1020; --card:#141b31; --line:#27304a; --fg:#e8ecf7; --muted:#94a0bd; --accent:#7c9cff; --danger:#ff8d8d; }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px;
    font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;
    background:radial-gradient(1200px 600px at 50% -20%,#1b2a55 0%,var(--bg) 55%); color:var(--fg); }
  main { width:min(680px,100%); background:var(--card); border:1px solid var(--line); border-radius:16px; padding:28px; box-shadow:0 18px 60px rgba(0,0,0,.35); }
  main.narrow { width:min(400px,100%); }
  h1 { margin:0 0 8px; font-size:1.45rem; }
  h2 { margin:26px 0 8px; font-size:1.05rem; }
  p { line-height:1.6; }
  .sub,.empty { color:var(--muted); }
  .eyebrow { margin:0 0 6px; color:var(--accent); font-size:.78rem; letter-spacing:.12em; text-transform:uppercase; }
  .alert { color:var(--danger); background:rgba(255,141,141,.1); border:1px solid rgba(255,141,141,.35); border-radius:8px; padding:8px 10px; }
  .notice { margin-top:14px; padding:12px 14px; border:1px solid rgba(124,156,255,.45); border-radius:10px; background:rgba(124,156,255,.1); }
  .notice .token-plain { display:block; margin:8px 0; padding:8px 10px; word-break:break-all; color:var(--fg); }
  form { display:grid; gap:10px; margin-top:18px; }
  label { font-size:.9rem; color:var(--muted); }
  input { width:100%; padding:11px 12px; border-radius:8px; border:1px solid #3a4a75; background:#0a1226; color:var(--fg); font-size:1rem; transition:border-color .15s, box-shadow .15s; }
  input::placeholder { color:#8b97b8; }
  input:focus { outline:none; border-color:var(--accent); box-shadow:0 0 0 3px rgba(124,156,255,.28); }
  button,.button { display:inline-block; margin-top:8px; padding:10px 16px; border:1px solid transparent; border-radius:8px;
    background:var(--accent); color:#08122b; font-weight:600; font-size:.95rem; text-decoration:none; cursor:pointer; }
  button:hover,.button:hover { filter:brightness(1.08); }
  button.danger { margin:0; padding:7px 12px; background:transparent; color:var(--danger); border-color:rgba(255,141,141,.4); font-size:.85rem; }
  .button.ghost { background:transparent; color:var(--fg); border-color:var(--line); }
  .top { display:flex; align-items:center; justify-content:space-between; gap:12px; }
  .actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .hosts,.tokens { list-style:none; margin:20px 0 0; padding:0; display:grid; gap:10px; }
  .host,.token { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px; border:1px solid var(--line); border-radius:10px; background:#101830; }
  .host-name,.token-name { font-weight:600; margin-bottom:4px; }
  .host-meta,.token-meta { display:flex; flex-wrap:wrap; gap:6px 12px; color:var(--muted); font-size:.85rem; }
  code { background:#0a1020; border:1px solid var(--line); border-radius:6px; padding:1px 6px; }
  .empty { margin:22px 0 4px; padding:18px; border:1px dashed var(--line); border-radius:10px; text-align:center; }
  .auth-links { margin-top:16px; font-size:.9rem; color:var(--muted); }
  .auth-links a { color:var(--accent); }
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

function requestHost(req) {
  const forwarded = req.headers['x-forwarded-host']
  const raw = Array.isArray(forwarded) ? forwarded[0] : (forwarded || req.headers.host || '')
  return String(raw).split(',')[0].trim()
}

/** 只在 xrzhang.online（含子域）下挂备案号。 */
function hasIcpFiling(host) {
  const name = String(host || '').split(':')[0].toLowerCase()
  return name === 'xrzhang.online' || name.endsWith('.xrzhang.online')
}

function icpFooter(host) {
  if (!hasIcpFiling(host)) return ''
  return `<footer class="icp-filing" style="max-width:960px;margin:28px auto 18px;padding:0 20px;text-align:center;color:#6b7799;font-size:12px;line-height:1.8">
  <a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer" style="color:inherit;text-decoration:none">京ICP备2026086573号-1</a>
</footer>`
}

function page(title, body, host = '') {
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
${icpFooter(host)}
</body>
</html>`
}

function loginPage(error, username = '', host = '') {
  return page('登录', `
<main class="narrow">
  <p class="eyebrow">DSH Access</p>
  <h1>登录 Hub</h1>
  <p class="sub">输入用户名与密码，查看并打开属于你的主机。</p>
  ${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/login">
    <label for="username">用户名</label>
    <input id="username" name="username" type="text" autocomplete="username" value="${escapeHtml(username)}" required autofocus>
    <label for="password">密码</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">登录</button>
  </form>
  <p class="auth-links">还没有账户？<a href="/register">注册账户</a></p>
</main>`, host)
}

function registerPage(error, username = '', needInvite = true, host = '') {
  return page('注册', `
<main class="narrow">
  <p class="eyebrow">DSH Access</p>
  <h1>注册账户</h1>
  <p class="sub">${needInvite ? '注册需要邀请码。' : '开放注册，无需邀请码。'}账户只属于你：你的主机和连接 token 对其他账户不可见。</p>
  ${error ? `<p class="alert" role="alert">${escapeHtml(error)}</p>` : ''}
  <form method="post" action="/register">
    <label for="username">用户名</label>
    <input id="username" name="username" type="text" autocomplete="username" minlength="2" maxlength="32" value="${escapeHtml(username)}" required autofocus>
    <label for="password">密码（至少 ${PASSWORD_MIN_LENGTH} 位）</label>
    <input id="password" name="password" type="password" autocomplete="new-password" minlength="${PASSWORD_MIN_LENGTH}" required>
    ${needInvite ? '<label for="invite">邀请码</label>' : ''}
    ${needInvite ? '<input id="invite" name="invite" type="password" autocomplete="off" required>' : ''}
    <button type="submit">注册并登录</button>
  </form>
  <p class="auth-links">已有账户？<a href="/login">去登录</a></p>
</main>`, host)
}

function unauthorizedPage(host = '') {
  return page('需要登录', `
<main class="narrow">
  <h1>需要登录</h1>
  <p class="sub">这个页面只对已登录的访问者开放。</p>
  <a class="button" href="/login">去登录</a>
</main>`, host)
}

function hostsPage(hosts, username, host = '') {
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
      <p class="sub" id="summary">共 ${hosts.length} 台在线。已登录：<strong>${escapeHtml(username)}</strong></p>
    </div>
    <div class="actions">
      <button class="button ghost" id="refresh" type="button">刷新</button>
      <a class="button ghost" href="/account">账户</a>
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

  return page('在线主机', `<main>${content}</main>`, host)
}

function accountPage(username, host = '') {
  return page('账户', `
<main>
  <div class="top">
    <div>
      <p class="eyebrow">DSH Access</p>
      <h1>账户</h1>
      <p class="sub">已登录：<strong>${escapeHtml(username)}</strong></p>
    </div>
    <div class="actions">
      <a class="button ghost" href="/hosts">在线主机</a>
      <a class="button ghost" href="/logout">退出</a>
    </div>
  </div>

  <h2>连接 token</h2>
  <p class="sub">connector 用这里的 token 接入 hub。token 明文只显示一次，请立即保存到 connector 的配置里。</p>
  <form id="create-token">
    <label for="token-name">名称</label>
    <input id="token-name" name="name" type="text" maxlength="${TOKEN_NAME_MAX}" placeholder="例如：家里的 MacBook" required>
    <button type="submit">生成 token</button>
  </form>
  <p class="alert" id="token-error" role="alert" hidden></p>
  <div class="notice" id="token-once" hidden>
    <p><strong>新 token（只显示一次）：</strong></p>
    <code class="token-plain" id="token-value"></code>
    <p class="sub">离开或刷新页面后无法再次查看；如果丢失，请撤销后重新生成。</p>
  </div>

  <h2>已有 token</h2>
  <ul class="tokens" id="tokens"></ul>
  <p class="empty" id="tokens-empty" hidden>还没有 token。生成一个给 connector 用。</p>
  <script>
    const list = document.getElementById('tokens')
    const empty = document.getElementById('tokens-empty')
    const form = document.getElementById('create-token')
    const nameInput = document.getElementById('token-name')
    const once = document.getElementById('token-once')
    const tokenValue = document.getElementById('token-value')
    const errorBox = document.getElementById('token-error')

    function showError(message) {
      errorBox.textContent = message
      errorBox.hidden = false
    }

    function row(token) {
      const li = document.createElement('li')
      li.className = 'token'

      const left = document.createElement('div')
      const name = document.createElement('div')
      name.className = 'token-name'
      name.textContent = token.name
      const meta = document.createElement('div')
      meta.className = 'token-meta'
      const created = document.createElement('span')
      created.textContent = '创建于 ' + new Date(token.createdAt).toLocaleString()
      const used = document.createElement('span')
      used.textContent = '最近使用 ' + (token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : '从未使用')
      meta.append(created, used)
      left.append(name, meta)

      const revoke = document.createElement('button')
      revoke.type = 'button'
      revoke.className = 'danger'
      revoke.dataset.id = token.id
      revoke.textContent = '撤销'
      li.append(left, revoke)
      return li
    }

    function render(tokens) {
      empty.hidden = tokens.length > 0
      list.replaceChildren(...tokens.map(row))
    }

    async function load() {
      try {
        const res = await fetch('/api/tokens', { headers: { accept: 'application/json' } })
        if (res.status === 401) { location.href = '/login'; return }
        const data = await res.json()
        render(Array.isArray(data?.value?.tokens) ? data.value.tokens : [])
      } catch {
        showError('加载 token 失败，请刷新重试。')
      }
    }

    form.addEventListener('submit', async event => {
      event.preventDefault()
      errorBox.hidden = true
      try {
        const res = await fetch('/api/tokens', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ name: nameInput.value.trim() }),
        })
        const data = await res.json().catch(() => ({}))
        if (!res.ok || !data?.ok) {
          showError(data?.error === 'invalid_name'
            ? '名称不合法（1-${TOKEN_NAME_MAX} 个字符）。'
            : '生成失败，请重试。')
          return
        }
        tokenValue.textContent = data.value.token
        once.hidden = false
        form.reset()
        await load()
      } catch {
        showError('生成失败，请重试。')
      }
    })

    list.addEventListener('click', async event => {
      const button = event.target.closest('button[data-id]')
      if (!button) return
      button.disabled = true
      try {
        const res = await fetch('/api/tokens/revoke', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ id: button.dataset.id }),
        })
        if (res.status === 401) { location.href = '/login'; return }
        if (!res.ok) showError('撤销失败，请重试。')
      } catch {
        showError('撤销失败，请重试。')
      }
      await load()
    })

    load()
  </script>
</main>`, host)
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

function redirect(res, location, status = 303, extraHeaders = {}) {
  res.writeHead(status, { location, 'cache-control': 'no-store', ...extraHeaders })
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

function signSession(secret, accountId, issuedAt = Date.now()) {
  const payload = Buffer.from(
    JSON.stringify({ iat: issuedAt, accountId: String(accountId) }),
    'utf8',
  ).toString('base64url')
  const signature = createHmac('sha256', secret).update(payload).digest('base64url')
  return `v1.${payload}.${signature}`
}

/** @returns {{ iat: number, accountId: string } | null} */
function verifySession(secret, value) {
  if (typeof value !== 'string') return null
  const parts = value.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  try {
    const expected = createHmac('sha256', secret).update(parts[1]).digest()
    const given = Buffer.from(parts[2], 'base64url')
    if (given.byteLength !== expected.byteLength || !timingSafeEqual(given, expected)) return null
    const data = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (!Number.isFinite(data?.iat) || typeof data.accountId !== 'string' || !data.accountId) return null
    const age = Date.now() - data.iat
    if (age < -60_000 || age > SESSION_TTL_MS) return null
    return { iat: data.iat, accountId: data.accountId }
  } catch {
    return null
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

/** 对 upgrade 请求回一个普通 HTTP 响应并关闭（未登录 / 无权限 / host 不在线 / 路径不对）。 */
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
  accounts = null,
  dataDir = null,
  username = DEFAULT_USERNAME,
  registerCode = undefined,
  openRegistration = false,
} = {}) {
  if (!tunnel) throw new Error('createHttpServer 需要 tunnel')
  if (tls && (!tls.cert || !tls.key)) {
    throw new Error('tls 需要同时提供 cert 与 key（PEM 文本）')
  }
  const secretKey = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret), 'utf8')
  const writeLog = typeof log === 'function' ? log : console.log
  const store = accounts ?? new AccountStore({
    dataDir,
    bootstrapUsername: username,
    bootstrapPassword: password,
    bootstrapAgentToken: agentToken,
    log: writeLog,
  })
  const ready = store.init()
  // 不阻塞创建；真正的错误在 start()/请求处理时暴露，这里避免 unhandledRejection。
  ready.catch(() => {})
  const expectedRegisterCode = registerCode === undefined
    ? String(password)
    : String(registerCode)
  const registrationOpen = openRegistration || Boolean(expectedRegisterCode)
  const handleAgentUpgrade = createAgentWsHandler({
    tunnel,
    authenticate: token => store.authenticateToken(token),
    log: writeLog,
  })

  /** 当前会话账户（公开信息）；未登录 / 账户已不存在返回 null。 */
  function currentAccount(req) {
    const session = verifySession(secretKey, readCookie(req, SESSION_COOKIE))
    if (!session) return null
    return store.getAccount(session.accountId)
  }

  /** 唯一的会话 cookie 构造点：浏览器登录/注册与 JSON API 登录共用。 */
  function sessionCookieHeader(accountId) {
    return `${SESSION_COOKIE}=${signSession(secretKey, accountId)}`
      + `; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE_SEC}`
  }

  /**
   * 读 JSON 请求体；失败时已经写好响应并返回 `undefined`。
   * 合法 JSON `null` 与失败要区分开，因此不用 null 当哨兵。
   */
  async function readJsonBody(req, res, limit = TOKEN_BODY_LIMIT) {
    let body
    try {
      body = await readBody(req, limit)
    } catch (error) {
      if (error.code === 'ERR_BODY_TOO_LARGE') {
        sendJson(res, 413, { ok: false, error: 'body_too_large' })
        return undefined
      }
      throw error
    }
    try {
      return JSON.parse(body)
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' })
      return undefined
    }
  }

  async function handleLogin(req, res) {
    if (req.method === 'GET') {
      if (currentAccount(req)) return redirect(res, '/hosts')
      return sendHtml(res, 200, loginPage(undefined, '', requestHost(req)))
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
    // 旧客户端只发 password：回退到引导账户名，保证既有部署/脚本不断。
    const usernameInput = (form.get('username') ?? '').trim() || store.bootstrapUsername
    const passwordInput = form.get('password') ?? ''
    const account = await store.verifyPassword(usernameInput, passwordInput)
    if (!account) {
      return sendHtml(res, 401, loginPage('用户名或密码不正确，请重试。', usernameInput, requestHost(req)))
    }

    res.writeHead(303, {
      location: '/hosts',
      'set-cookie': sessionCookieHeader(account.id),
      'cache-control': 'no-store',
    })
    res.end()
  }

  async function handleRegister(req, res) {
    if (req.method === 'GET') {
      if (currentAccount(req)) return redirect(res, '/account')
      const open = registrationOpen
      return sendHtml(res, 200, registerPage(open ? '' : '注册未开放：管理员没有配置邀请码。', '', !openRegistration, requestHost(req)))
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
    const usernameInput = (form.get('username') ?? '').trim()
    const passwordInput = form.get('password') ?? ''
    const inviteInput = form.get('invite') ?? ''

    if (!openRegistration && (!expectedRegisterCode || !safeStringEqual(inviteInput, expectedRegisterCode))) {
      return sendHtml(res, 400, registerPage('邀请码不正确，无法注册。', usernameInput, true, requestHost(req)))
    }
    if (!USERNAME_PATTERN.test(usernameInput)) {
      return sendHtml(res, 400, registerPage('用户名需为 2-32 个字符，且不含空白。', usernameInput, !openRegistration, requestHost(req)))
    }
    if (passwordInput.length < PASSWORD_MIN_LENGTH) {
      return sendHtml(res, 400, registerPage(`密码至少 ${PASSWORD_MIN_LENGTH} 位。`, usernameInput, !openRegistration, requestHost(req)))
    }

    let account
    try {
      account = await store.createAccount(usernameInput, passwordInput)
    } catch (error) {
      if (error.code === 'duplicate_username') {
        return sendHtml(res, 409, registerPage('用户名已被占用，请换一个。', usernameInput, !openRegistration, requestHost(req)))
      }
      throw error
    }

    res.writeHead(303, {
      location: '/account',
      'set-cookie': sessionCookieHeader(account.id),
      'cache-control': 'no-store',
    })
    res.end()
  }

  /**
   * 原生客户端用：POST /api/login，JSON { username?, password }，不产生 3xx。
   * username 缺省时回退到引导账户（兼容旧 App）。
   * 成功 200 { ok:true } + Set-Cookie；失败 401 { ok:false, error:'bad_password' }。
   */
  async function handleApiLogin(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' })
    }

    const input = await readJsonBody(req, res, LOGIN_BODY_LIMIT)
    if (input === undefined) return

    const usernameInput = (typeof input?.username === 'string' ? input.username.trim() : '')
      || store.bootstrapUsername
    const passwordInput = typeof input?.password === 'string' ? input.password : ''
    const account = await store.verifyPassword(usernameInput, passwordInput)
    if (!account) {
      return sendJson(res, 401, { ok: false, error: 'bad_password' })
    }

    return sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookieHeader(account.id) })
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

  /**
   * 安装包下载：GET /downloads/<file>，从 HUB_DOWNLOAD_DIR 读。
   * 用于 `dsh plugin add https://<hub>/downloads/<pkg>.tgz` 这种安装方式。
   */
  function handleDownload(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, '405 Method Not Allowed', { allow: 'GET, HEAD' })
    }
    const base = process.env.HUB_DOWNLOAD_DIR
    if (!base) return sendText(res, 404, '404 未启用下载目录')

    let rel
    try {
      rel = decodeURIComponent(pathname.slice('/downloads/'.length))
    } catch {
      return sendText(res, 400, '400 非法路径')
    }
    // 只允许单层文件名，杜绝 ../ 与绝对路径。
    if (!rel || rel.includes('\0') || rel.includes('/') || rel.includes('\\')) {
      return sendText(res, 403, '403 拒绝访问')
    }

    const file = join(base, rel)
    let stat
    try {
      stat = statSync(file)
    } catch {
      return sendText(res, 404, '404 未找到')
    }
    if (!stat.isFile()) return sendText(res, 404, '404 未找到')

    const type = rel.endsWith('.tgz') || rel.endsWith('.tar.gz')
      ? 'application/gzip'
      : rel.endsWith('.json') ? 'application/json' : 'application/octet-stream'
    res.writeHead(200, {
      'content-type': type,
      'content-length': stat.size,
      'cache-control': 'no-store',
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(file).pipe(res)
  }

  function handleHosts(req, res) {
    const account = currentAccount(req)
    if (!account) return sendHtml(res, 401, unauthorizedPage(requestHost(req)))
    return sendHtml(res, 200, hostsPage(tunnel.listHosts({ accountId: account.id }), account.username, requestHost(req)))
  }

  /** 原生客户端用：GET /api/hosts，返回本账户的 { hosts: [{ hostId, name, connectedAt }] }。 */
  function handleApiHosts(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'GET' })
    }
    const account = currentAccount(req)
    if (!account) return sendJson(res, 401, { error: 'unauthorized' })
    return sendJson(res, 200, { hosts: tunnel.listHosts({ accountId: account.id }) })
  }

  function handleAccount(req, res) {
    if (req.method !== 'GET') {
      return sendText(res, 405, '405 Method Not Allowed', { allow: 'GET' })
    }
    const account = currentAccount(req)
    if (!account) return sendHtml(res, 401, unauthorizedPage())
    return sendHtml(res, 200, accountPage(account.username, requestHost(req)))
  }

  function handleApiMe(req, res) {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET' })
    }
    const account = currentAccount(req)
    if (!account) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    return sendJson(res, 200, { ok: true, value: { username: account.username } })
  }

  async function handleApiTokens(req, res) {
    const account = currentAccount(req)
    if (!account) return sendJson(res, 401, { ok: false, error: 'unauthorized' })

    if (req.method === 'GET') {
      return sendJson(res, 200, { ok: true, value: { tokens: store.listTokens(account.id) } })
    }
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'GET, POST' })
    }

    const input = await readJsonBody(req, res)
    if (input === undefined) return
    const rawName = typeof input?.name === 'string' ? input.name.trim() : ''
    if (rawName.length === 0 || rawName.length > TOKEN_NAME_MAX) {
      return sendJson(res, 400, { ok: false, error: 'invalid_name' })
    }

    const created = await store.createToken(account.id, rawName)
    return sendJson(res, 201, {
      ok: true,
      value: { token: created.token, id: created.id, name: created.name },
    })
  }

  async function handleApiTokensRevoke(req, res) {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'method_not_allowed' }, { allow: 'POST' })
    }
    const account = currentAccount(req)
    if (!account) return sendJson(res, 401, { ok: false, error: 'unauthorized' })

    const input = await readJsonBody(req, res)
    if (input === undefined) return
    const id = typeof input?.id === 'string' ? input.id : ''
    if (!id) return sendJson(res, 400, { ok: false, error: 'invalid_id' })
    const removed = await store.revokeToken(account.id, id)
    if (!removed) return sendJson(res, 404, { ok: false, error: 'not_found' })
    return sendJson(res, 200, { ok: true })
  }

  function handleProxy(req, res, match, search) {
    const account = currentAccount(req)
    if (!account) return sendText(res, 401, '401 未登录：请先访问 /login')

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
    if (tunnel.ownerOf(hostId) !== account.id) {
      writeLog(`[proxy] ${req.method} ${sanitizeLogValue(path)} -> ${hostId} 403 跨账户`)
      return sendText(res, 403, `403 无权访问该主机：${hostId}`)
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

  /** 浏览器 Upgrade（WebSocket 握手）：鉴权 + 账户归属检查后交给 tunnel 开 upgrade 流。 */
  function handleUpgrade(req, socket, head) {
    // 原始 socket 的错误必须自己吞掉，否则会以未捕获 'error' 结束进程。
    socket.on('error', () => socket.destroy())

    const { pathname, search } = splitUrl(req.url)
    const match = /^\/h\/([^/]+)(\/.*)?$/.exec(pathname)
    if (!match) return rejectUpgrade(socket, 404, '404 未找到')
    const account = currentAccount(req)
    if (!account) return rejectUpgrade(socket, 401, '401 未登录：请先访问 /login')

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
    if (tunnel.ownerOf(hostId) !== account.id) {
      writeLog(`[proxy] WS ${sanitizeLogValue(path)} -> ${hostId} 403 跨账户`)
      return rejectUpgrade(socket, 403, `403 无权访问该主机：${hostId}`)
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
    await ready
    const { pathname, search } = splitUrl(req.url)

    if (pathname === '/login') return handleLogin(req, res)
    if (pathname.startsWith('/downloads/')) return handleDownload(req, res, pathname)
    if (pathname === '/register') return handleRegister(req, res)
    if (pathname === '/logout') return handleLogout(req, res)
    if (pathname === '/api/login' || pathname === '/api/login/') return handleApiLogin(req, res)
    if (pathname === '/') return redirect(res, currentAccount(req) ? '/hosts' : '/login')
    if (pathname === '/hosts' || pathname === '/hosts/') return handleHosts(req, res)
    if (pathname === '/account' || pathname === '/account/') return handleAccount(req, res)
    if (pathname === '/api/hosts' || pathname === '/api/hosts/') return handleApiHosts(req, res)
    if (pathname === '/api/me' || pathname === '/api/me/') return handleApiMe(req, res)
    if (pathname === '/api/tokens' || pathname === '/api/tokens/') return handleApiTokens(req, res)
    if (pathname === '/api/tokens/revoke' || pathname === '/api/tokens/revoke/') {
      return handleApiTokensRevoke(req, res)
    }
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
    if (match) {
      // 必须带尾斜杠：页面里的相对路径（api/remote.mux、dsh-access/status）
      // 以 document.baseURI 为基准，缺了斜杠会解析到上一层，插件/实时流会 404。
      if (!match[2] || match[2] === '') {
        return redirect(res, `/h/${match[1]}/${search}`, 308)
      }
      return handleProxy(req, res, match, search)
    }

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
 * 组合账户存储 + tunnel + HTTP(S)；start() 返回实际端口（支持 0）。
 *
 * `dataDir` 为空时账户只存在内存里（测试/嵌入用）；生产入口 index.js 传入
 * HUB_DATA_DIR。`tls: { cert, key }`（PEM 文本）存在时用 node:https 建 server。
 * `start({ tunnelPort: null })` 表示不监听 TCP 隧道端口：生产只需要 443 上的
 * `/agent` WSS，TCP 仅用于本地/兼容测试。
 */
export function createHub({
  password = DEFAULT_PASSWORD,
  agentToken = DEFAULT_AGENT_TOKEN,
  username = DEFAULT_USERNAME,
  registerCode = undefined,
  openRegistration = false,
  dataDir = null,
  secret = randomBytes(32),
  log = console.log,
  openTimeoutMs,
  tls = null,
} = {}) {
  const accounts = new AccountStore({
    dataDir,
    bootstrapUsername: username,
    bootstrapPassword: password,
    bootstrapAgentToken: agentToken,
    registerCode,
    openRegistration,
    log,
  })
  const ready = accounts.init()
  ready.catch(() => {})
  const tunnel = new TunnelServer({
    token: agentToken,
    authenticate: rawToken => accounts.authenticateToken(rawToken),
    log,
    openTimeoutMs,
  })
  const httpServer = createHttpServer({
    password,
    agentToken,
    secret,
    tunnel,
    tls,
    log,
    accounts,
    username,
    registerCode,
    openRegistration,
  })
  const protocol = tls?.cert && tls?.key ? 'https' : 'http'
  let started = false

  return {
    httpServer,
    tunnel,
    accounts,
    dataDir,
    protocol,
    listHosts: options => tunnel.listHosts(options),
    async start({ httpPort = DEFAULT_HTTP_PORT, tunnelPort = DEFAULT_TUNNEL_PORT, host = '0.0.0.0' } = {}) {
      if (started) throw new Error('hub 已经启动')
      await ready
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
        accounts.flush(),
      ])
    },
  }
}
