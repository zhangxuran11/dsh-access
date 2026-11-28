/**
 * upgrade（WebSocket 透传）全链路验证：
 *   本地 dsh web ← connector ← hub 隧道 ← 浏览器侧原始 upgrade
 *
 * 前置：hub 已在 8787/8788 启动，隔离 profile 的 dsh web 已在 --dsh 的端口启动。
 *
 * 用法：
 *   node scripts/e2e-ws.mjs --dsh "http://127.0.0.1:57401/?token=..."
 *        [--hub http://127.0.0.1:8787] [--password dsh-dev]
 *        [--tunnel-port 8788] [--agent-token dev-agent-token]
 *        [--path /api/remote.mux] [--no-origin] [--hold 2000]
 */
import { createHash, randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { URL } from 'node:url'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, index, all) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), all[index + 1]])
    return pairs
  }, []),
)
const hub = (args.hub ?? 'http://127.0.0.1:8787').replace(/\/$/, '')
const password = args.password ?? 'dsh-dev'
const wsPath = args.path ?? '/api/remote.mux'
const holdMs = Number(args.hold ?? 2000)
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

function jar() {
  const map = new Map()
  return {
    header: () => [...map].map(([k, v]) => `${k}=${v}`).join('; '),
    absorb(setCookie) {
      for (const line of [].concat(setCookie ?? [])) {
        const [pair] = line.split(';')
        const index = pair.indexOf('=')
        if (index > 0) map.set(pair.slice(0, index), pair.slice(index + 1))
      }
    },
  }
}

function call(url, { method = 'GET', body, headers = {}, cookies } = {}) {
  const target = new URL(url)
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers: {
        ...headers,
        ...(cookies?.header() ? { cookie: cookies.header() } : {}),
      },
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        cookies?.absorb(res.headers['set-cookie'])
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

/** 发起一次真实 WebSocket 握手，返回可观察的原始 socket 状态。 */
function openUpgrade({ url, cookie, origin }) {
  const target = new URL(url)
  const state = { buffer: Buffer.alloc(0), closed: false, error: null, statusLine: null, headers: {}, rest: Buffer.alloc(0) }
  const socket = netConnect({ host: target.hostname, port: target.port })
  socket.on('data', chunk => {
    state.buffer = Buffer.concat([state.buffer, chunk])
    const text = state.buffer.toString('latin1')
    const end = text.indexOf('\r\n\r\n')
    if (end < 0) return
    if (!state.statusLine) {
      const lines = text.slice(0, end).split('\r\n')
      state.statusLine = lines[0]
      for (const line of lines.slice(1)) {
        const index = line.indexOf(':')
        if (index > 0) state.headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
      }
    }
    // latin1 逐字节映射，end + 4 就是头结束的字节偏移。
    state.rest = state.buffer.subarray(end + 4)
  })
  socket.on('error', error => { state.error = error.message })
  socket.on('close', () => { state.closed = true })

  const key = randomBytes(16).toString('base64')
  state.key = key
  const lines = [
    `GET ${target.pathname}${target.search} HTTP/1.1`,
    `Host: ${target.host}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
    ...(origin ? [`Origin: ${origin}`] : []),
    ...(cookie ? [`Cookie: ${cookie}`] : []),
    '',
    '',
  ]
  socket.write(lines.join('\r\n'))
  return {
    state,
    socket,
    wait(ms) {
      return new Promise(resolve => setTimeout(resolve, ms))
    },
    destroy() {
      socket.destroy()
    },
  }
}

function fail(message) {
  console.error(`\nFAIL  ${message}`)
  process.exit(1)
}

if (!args.dsh) {
  console.error('用法: node scripts/e2e-ws.mjs --dsh "<dsh token URL>" [--hub ...]')
  process.exit(2)
}

// 1. 登录 dsh（token URL）+ 建立浏览器 cookie
const dshJar = jar()
const dshTarget = new URL(args.dsh)
const dshOrigin = `${dshTarget.protocol}//${dshTarget.host}`
const tokenExchange = await call(args.dsh, { cookies: dshJar })
record('dsh token 登录', tokenExchange.status >= 200 && tokenExchange.status < 400, `status=${tokenExchange.status}`)
const root = await call(`${dshOrigin}/`, { cookies: dshJar })
record('dsh 首页会话', root.status === 200, `status=${root.status} bytes=${root.body.length}`)

// 2. 让 connector 连到 hub
const connect = await call(`${dshOrigin}/dsh-access/hub/connect`, {
  method: 'POST',
  cookies: dshJar,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    host: '127.0.0.1',
    port: Number(args['tunnel-port'] ?? 8788),
    token: args['agent-token'] ?? 'dev-agent-token',
    name: 'e2e-ws-host',
  }),
})
record('connector 连接 hub', connect.status === 200, `status=${connect.status} ${connect.body.slice(0, 90)}`)

let tunnelUp = false
for (let attempt = 0; attempt < 20; attempt += 1) {
  const status = await call(`${dshOrigin}/dsh-access/status`, { cookies: dshJar })
  try { tunnelUp = JSON.parse(status.body).value.hub.connected === true } catch { tunnelUp = false }
  if (tunnelUp) break
  await new Promise(resolve => setTimeout(resolve, 300))
}
record('隧道握手完成', tunnelUp, tunnelUp ? 'HELLO_OK' : '6s 内未连上')
if (!tunnelUp) fail('隧道没有连上，后续 upgrade 无法进行')

// 3. 登录 hub，取 hostId
const session = jar()
const login = await call(`${hub}/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: `password=${encodeURIComponent(password)}`,
  cookies: session,
})
record('hub 登录', login.status === 303, `status=${login.status}`)

const hosts = await call(`${hub}/hosts`, { cookies: session })
const hostMatch = hosts.body.match(/href="\/h\/([^"/]+)\/"/) ?? hosts.body.match(/h_[0-9a-f]{8,}/)
const hostId = hostMatch?.[1] ?? hostMatch?.[0]
record('主机列表包含在线 host', Boolean(hostId), `hostId=${hostId ?? '无'}`)
if (!hostId) fail('hub 主机列表里没有在线 host')

// 4. 对 /h/<hostId>/<path> 发真实 upgrade
const hubTarget = new URL(hub)
const upgradeUrl = `${hub}/h/${encodeURIComponent(hostId)}${wsPath.startsWith('/') ? wsPath : `/${wsPath}`}`
const origin = args['no-origin'] ? null : hubTarget.origin
const client = openUpgrade({ url: upgradeUrl, cookie: session.header(), origin })

const deadline = Date.now() + 8_000
while (!client.state.statusLine && Date.now() < deadline) {
  if (client.state.error) break
  await client.wait(20)
}
if (!client.state.statusLine) {
  client.destroy()
  fail(`8s 内没有收到握手响应（error=${client.state.error ?? '无'}，已收到 ${client.state.buffer.byteLength}B）`)
}

const is101 = /^HTTP\/1\.1 101\b/.test(client.state.statusLine)
record('upgrade 收到 101', is101, `statusLine="${client.state.statusLine}" hostId=${hostId}`)
if (!is101) {
  client.destroy()
  fail(`握手被拒绝：${client.state.statusLine}`)
}

// 握手响应必须对应我们这次请求的 key，证明是真实 endpoint 算出来的而不是隧道伪造的。
const expectedAccept = createHash('sha1').update(client.state.key + WS_GUID).digest('base64')
record(
  'sec-websocket-accept 与 key 匹配',
  client.state.headers['sec-websocket-accept'] === expectedAccept,
  `accept=${client.state.headers['sec-websocket-accept'] ?? '无'}`,
)

// 5. 保持连接，确认没有立刻断开
const bytesAt101 = client.state.rest.byteLength
await client.wait(holdMs)
const alive = !client.state.closed && !client.state.error
record(
  `保持 ${holdMs}ms 未断开`,
  alive,
  `closed=${client.state.closed} error=${client.state.error ?? '无'} 101后已收 ${bytesAt101}B 当前 ${client.state.rest.byteLength}B`,
)
client.destroy()
await client.wait(50)

console.log('\n握手响应头:')
for (const [name, value] of Object.entries(client.state.headers)) console.log(`  ${name}: ${value}`)
console.log(`\nupgrade URL: ${upgradeUrl}`)
console.log(`hostId: ${hostId}`)
console.log(`状态行: ${client.state.statusLine}`)

const failed = results.filter(result => !result.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
