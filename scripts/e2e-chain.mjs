/**
 * 全链路端到端验证：hub（8787）→ 隧道 → connector → 本地 dsh web（57401）。
 *
 * 前置：
 *   1. `node hub/index.js`（env HUB_PASSWORD/HUB_AGENT_TOKEN 用默认值即可）
 *   2. 隔离 profile 的 dsh web 已启动在 57401
 *   3. connector 已通过 POST /dsh-access/hub/connect 连上 hub
 *
 * 用法：node scripts/e2e-chain.mjs [--hub http://127.0.0.1:8787] [--password dsh-dev]
 */
import { request as httpRequest } from 'node:http'
import { URL } from 'node:url'

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, index, all) => {
    if (arg.startsWith('--')) pairs.push([arg.slice(2), all[index + 1]])
    return pairs
  }, []),
)
const hub = args.hub ?? 'http://127.0.0.1:8787'
const password = args.password ?? 'dsh-dev'

const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

/** 最小 cookie 罐。 */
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

const session = jar()

// 1. 登录钩子：拿 cookie
const login = await call(`${hub}/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: `password=${encodeURIComponent(password)}`,
  cookies: session,
})
record('hub 登录', login.status === 303, `status=${login.status}`)

// 1.5 如给了 dsh token，就先把 connector 连到 hub（一条命令跑完整链路）。
if (args.dsh) {
  const dshJar = jar()
  const dshTarget = new URL(args.dsh)
  const dshOrigin = `${dshTarget.protocol}//${dshTarget.host}`
  await call(args.dsh, { cookies: dshJar })
  await call(`${dshOrigin}/`, { cookies: dshJar })
  const connect = await call(`${dshOrigin}/dsh-access/hub/connect`, {
    method: 'POST',
    cookies: dshJar,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      host: '127.0.0.1',
      port: Number(args['tunnel-port'] ?? 8788),
      token: args['agent-token'] ?? 'dev-agent-token',
      name: 'e2e-host',
    }),
  })
  record('connector 连接 hub', connect.status === 200, `status=${connect.status} ${connect.body.slice(0, 90)}`)

  let connected = false
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await call(`${dshOrigin}/dsh-access/status`, { cookies: dshJar })
    try { connected = JSON.parse(status.body).value.hub.connected === true } catch { connected = false }
    if (connected) break
    await new Promise(resolve => setTimeout(resolve, 300))
  }
  record('隧道握手完成', connected, connected ? 'HELLO_OK' : '5s 内未连上')
}

// 2. 主机列表里应有已连接的 host
const hosts = await call(`${hub}/hosts`, { cookies: session })
const hostMatch = hosts.body.match(/h_[0-9a-f]{8,}/)
record('主机列表包含在线 host', hosts.status === 200 && Boolean(hostMatch),
  `status=${hosts.status} hostId=${hostMatch?.[0] ?? '无'}`)

if (!hostMatch) {
  console.log('\n没有在线 host：先确认 connector 已 /hub/connect 且 hub 收到 HELLO')
  process.exit(1)
}
const hostId = hostMatch[0]
const base = `${hub}/h/${hostId}`

// 3. 页面：应返回 dsh 的 index（含 base href 与 assets）
const page = await call(`${base}/`, { cookies: session })
record('打开主机页面', page.status === 200 && page.body.includes('assets/index-'),
  `status=${page.status} bytes=${page.body.length}`)

// 4. /api：应返回 server-response
const api = await call(`${base}/api/session/list`, {
  method: 'POST',
  cookies: session,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'e2e-1', method: 'session/list', payload: { args: { _request: {} } } }),
})
let apiJson
try { apiJson = JSON.parse(api.body) } catch { apiJson = null }
record('/api 会话列表', api.status === 200 && apiJson?.type === 'server-response',
  `status=${api.status} body=${api.body.slice(0, 100)}`)

// 5. 静态资源：index 里引用的 JS 应能取到
const assetMatch = page.body.match(/assets\/index-[A-Za-z0-9_-]+\.js/)
if (assetMatch) {
  const asset = await call(`${base}/${assetMatch[0]}`, { cookies: session })
  record('静态资源可加载', asset.status === 200 && asset.body.length > 1000,
    `${assetMatch[0]} status=${asset.status} bytes=${asset.body.length}`)
} else {
  record('静态资源可加载', false, 'index 里没找到 assets/index-*.js')
}

// 6. 未登录访问被拒
const anon = await call(`${hub}/hosts`)
record('未登录被拒', anon.status === 401, `status=${anon.status}`)

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
