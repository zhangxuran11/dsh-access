/**
 * M1 端到端冒烟：所有者开监听 → 生成配对码 → 设备配对 → 页面 / API / WS → 撤销。
 *
 * 用法：node scripts/m1-smoke.mjs "<带 token 的 owner URL>"
 * 前置：隔离 profile 已启动 `dsh --profile access-dev --port 57401 --no-open`。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import { URL } from 'node:url'

const ownerUrl = process.argv[2]
if (!ownerUrl) {
  console.error('缺少 owner URL')
  process.exit(2)
}

const results = []
function record(name, ok, detail) {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
}

/** 简易 cookie 罐。 */
function cookieJar() {
  const jar = new Map()
  return {
    header() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') },
    absorb(setCookie) {
      if (!setCookie) return
      for (const line of Array.isArray(setCookie) ? setCookie : [setCookie]) {
        const [pair] = line.split(';')
        const index = pair.indexOf('=')
        if (index > 0) jar.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim())
      }
    },
    get(name) { return jar.get(name) },
  }
}

function fetchHttp(url, { method = 'GET', headers = {}, body, jar } = {}) {
  const target = new URL(url)
  const lib = target.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = lib({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method,
      headers: {
        ...headers,
        ...(jar?.header() ? { cookie: jar.header() } : {}),
      },
      rejectUnauthorized: false,
    }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        jar?.absorb(res.headers['set-cookie'])
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

/** 用原始 TLS socket 发 upgrade 请求，只看状态行。 */
function wsProbe(host, port, path, cookie) {
  return new Promise(resolve => {
    const socket = tlsConnect({ host, port, rejectUnauthorized: false }, () => {
      socket.write([
        `GET ${path} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...(cookie ? [`Cookie: ${cookie}`] : []),
        '',
        '',
      ].join('\r\n'))
    })
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('latin1')
      if (buffer.includes('\r\n')) {
        socket.destroy()
        resolve(buffer.split('\r\n')[0])
      }
    })
    socket.on('error', error => resolve(`ERROR ${error.message}`))
    socket.setTimeout(5000, () => { socket.destroy(); resolve('TIMEOUT') })
  })
}

const owner = cookieJar()

// 1. 用 token 登录：token 交换是 303 + Set-Cookie，再请求首页确认 200。
const login = await fetchHttp(ownerUrl, { jar: owner })
const home = await fetchHttp('http://127.0.0.1:57401/', { jar: owner })
record('owner 登录', login.status === 303 && home.status === 200, `exchange=${login.status} home=${home.status}`)

// 2. 开监听。
const enable = await fetchHttp('http://127.0.0.1:57401/dsh-access/enable', {
  method: 'POST',
  jar: owner,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ port: 7443, bindAddress: '127.0.0.1' }),
})
let enabled
try { enabled = JSON.parse(enable.body) } catch { enabled = null }
record('开监听', enable.status === 200 && enabled?.ok === true && enabled.value.enabled === true,
  `status=${enable.status} port=${enabled?.value?.port} fp=${enabled?.value?.fingerprint?.slice(0, 17)}…`)

// 3. 生成配对码。
const pairStart = await fetchHttp('http://127.0.0.1:57401/dsh-access/pair/start', {
  method: 'POST', jar: owner, headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'smoke-pc' }),
})
const pair = JSON.parse(pairStart.body)
record('生成配对码', pairStart.status === 200 && pair.ok === true && pair.value.code.length === 8,
  `code=${pair.value?.code}`)

// 4. 设备配对（HTTPS，自签）。
const device = cookieJar()
const claim = await fetchHttp(pair.value.url, { jar: device })
record('设备配对', claim.status === 303 && Boolean(device.get('dsh-access-device')),
  `status=${claim.status} cookie=${device.get('dsh-access-device')?.slice(0, 12)}…`)

// 5. 设备打开页面。
const page = await fetchHttp('https://127.0.0.1:7443/', { jar: device })
record('设备打开页面', page.status === 200 && page.body.length > 10_000,
  `status=${page.status} bytes=${page.body.length}`)

// 6. 设备调 /api。
const api = await fetchHttp('https://127.0.0.1:7443/api/session/list', {
  method: 'POST', jar: device,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ type: 'client-request', rpcId: 'm1-smoke-1', method: 'session/list', payload: { args: { _request: {} } } }),
})
let apiJson
try { apiJson = JSON.parse(api.body) } catch { apiJson = null }
record('设备调用 /api', api.status === 200 && apiJson?.type === 'server-response',
  `status=${api.status} body=${api.body.slice(0, 80)}`)

// 7. 设备建 WS。
const ws = await wsProbe('127.0.0.1', 7443, '/api/remote.mux', device.header())
record('设备建立 WS', ws.includes('101'), ws)

// 8. 未配对访问被拒。
const anon = await fetchHttp('https://127.0.0.1:7443/')
record('未配对被拒', anon.status === 401, `status=${anon.status}`)

// 9. 撤销后立即失效。
const status = JSON.parse((await fetchHttp('http://127.0.0.1:57401/dsh-access/status', { jar: owner })).body)
const deviceId = status.value.devices.at(-1)?.id
const revoke = await fetchHttp('http://127.0.0.1:57401/dsh-access/devices/revoke', {
  method: 'POST', jar: owner, headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: deviceId }),
})
const afterRevoke = await fetchHttp('https://127.0.0.1:7443/', { jar: device })
record('撤销立即生效', revoke.status === 200 && afterRevoke.status === 401,
  `revoke=${revoke.status} after=${afterRevoke.status}`)

// 10. 关闭监听。
const disable = await fetchHttp('http://127.0.0.1:57401/dsh-access/disable', { method: 'POST', jar: owner })
record('关监听', disable.status === 200 && JSON.parse(disable.body).value.enabled === false,
  `status=${disable.status}`)

const failed = results.filter(r => !r.ok)
console.log(`\n${results.length - failed.length}/${results.length} 通过`)
process.exit(failed.length === 0 ? 0 : 1)
