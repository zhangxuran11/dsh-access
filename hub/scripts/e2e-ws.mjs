#!/usr/bin/env node
/**
 * 端到端验证：真实 connector（connector/lib/agent-link.js）通过 WebSocket 连 hub。
 *
 *  1. HTTP 阶段：hub 明文 http，connector 用 ws:// 连 /agent；
 *  2. TLS 阶段：hub 用 node:https 直接终止 TLS，connector 用 wss:// 连 /agent。
 *
 * TLS 阶段在子进程里跑：Node 的全局 WebSocket（undici）只在进程启动时读取
 * NODE_EXTRA_CA_CERTS。证书由 node:crypto 自签（机器上没有 openssl），写到
 * 系统临时目录，跑完即删。
 *
 * 用法：node hub/scripts/e2e-ws.mjs
 * 输出以 `[e2e]` 开头的行是证据；失败时进程退出码非 0。
 *
 * 注意：这是**手工验证脚本**，允许跨目录 import connector 的实现；
 * hub 运行时本身不依赖 connector（mux/ws 两边各有一份等价实现）。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, createServer } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createAgentLink } from '../../connector/lib/agent-link.js'
import { createSelfSignedCertificate } from '../../connector/lib/selfsigned.js'
import { createHub } from '../lib/server.js'

const PASSWORD = 'e2e-pass'
const AGENT_TOKEN = 'e2e-agent-token'
const HOST_NAME = 'e2e-host'
const SCRIPT = fileURLToPath(import.meta.url)

function parseArgs(argv) {
  const options = { tlsPhase: false, certPath: null, keyPath: null }
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tls-phase') options.tlsPhase = true
    else if (argv[i] === '--cert') options.certPath = argv[++i]
    else if (argv[i] === '--key') options.keyPath = argv[++i]
  }
  return options
}

function fail(message) {
  console.error(`[e2e] FAIL: ${message}`)
  process.exitCode = 1
  throw new Error(message)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value
      try {
        value = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (value) return resolve(value)
      if (Date.now() > deadline) return reject(new Error(`等待超时: ${label}`))
      setTimeout(tick, 20)
    }
    tick()
  })
}

/** hub 背后的「本机主监听」：一个 owner cookie 端点 + 一个 echo 端点。 */
function startTargetServer() {
  const server = createServer((req, res) => {
    if ((req.url ?? '').startsWith('/__dsh_owner')) {
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'set-cookie': 'dsh_session=e2e-owner; Path=/; HttpOnly',
      })
      res.end('owner')
      return
    }
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`local:${req.method} ${req.url} ${Buffer.concat(chunks).toString('utf8')}`)
    })
  })
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        server,
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

/** agent-link 需要的最小插件上下文：主监听地址 + 本机会话换取。 */
function fakeContext(origin) {
  return {
    get(name) {
      if (name === 'webServer') return { getOrigin: () => origin }
      if (name === 'connection') {
        return {
          authenticatedUrl: base => new URL('/__dsh_owner?token=e2e', base).href,
        }
      }
      return undefined
    },
  }
}

function requestJson({ secure, port, method = 'GET', path = '/', headers = {}, body }, ca) {
  const options = {
    host: '127.0.0.1',
    port,
    method,
    path,
    headers: { ...headers, connection: 'close' },
  }
  if (secure) options.ca = ca
  const send = secure ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = send(options, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

async function runPhase({ label, secure, cert, key }) {
  const wsScheme = secure ? 'wss' : 'ws'
  const httpScheme = secure ? 'https' : 'http'
  const target = await startTargetServer()
  const hubLog = message => console.log(`[e2e:${label}] ${message}`)
  const hub = createHub({
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    secret: `e2e-${label}-secret`,
    tls: secure ? { cert, key } : null,
    log: hubLog,
  })

  let link
  try {
    const ports = await hub.start({ httpPort: 0, tunnelPort: null, host: '127.0.0.1' })
    assert(ports.protocol === httpScheme, `hub 协议应为 ${httpScheme}，实际 ${ports.protocol}`)
    assert(ports.tunnelPort === null, 'hub 不应监听 TCP 隧道端口')
    console.log(`[e2e:${label}] hub 启动 ${httpScheme}://127.0.0.1:${ports.httpPort}（tunnelPort=null）`)

    // 1) 登录拿会话 cookie（https 时校验自签证书）。
    const login = await requestJson({
      secure,
      port: ports.httpPort,
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    }, cert)
    assert(login.status === 200, `登录应 200，实际 ${login.status}`)
    const cookieLine = [].concat(login.headers['set-cookie'] ?? [])
      .find(value => value.startsWith('hub_session='))
    assert(cookieLine, '登录应下发 hub_session cookie')
    const cookie = cookieLine.split(';')[0]
    console.log(`[e2e:${label}] 登录成功（${httpScheme}）`)

    // 2) connector 用 WebSocket 连 /agent。
    link = createAgentLink(fakeContext(target.origin), {
      log: {
        info: message => console.log(`[e2e:${label}] connector: ${message}`),
        warn: message => console.log(`[e2e:${label}] connector warn: ${message}`),
        error: message => console.log(`[e2e:${label}] connector error: ${message}`),
      },
    })
    const initial = await link.connect({
      host: '127.0.0.1',
      port: ports.httpPort,
      token: AGENT_TOKEN,
      name: HOST_NAME,
      secure,
    })
    assert(initial.secure === secure, `connector 应使用 ${wsScheme}，status.secure=${initial.secure}`)

    await waitFor(() => link.status().connected, 8_000, 'connector 连上 hub（HELLO_OK）')
    const status = link.status()
    const hostId = status.hostId
    assert(hostId, 'connector 应有 hostId')
    assert(status.secure === secure, `connector 状态 secure 应为 ${secure}`)
    console.log(`[e2e:${label}] connector 已连上 ${wsScheme}://127.0.0.1:${ports.httpPort}/agent hostId=${hostId}`)

    // 3) /api/hosts 能看到 host。
    const hosts = await requestJson({
      secure,
      port: ports.httpPort,
      path: '/api/hosts',
      headers: { cookie },
    }, cert)
    assert(hosts.status === 200, `/api/hosts 应 200，实际 ${hosts.status}`)
    const listed = JSON.parse(hosts.body).hosts
    assert(listed.some(host => host.hostId === hostId), `/api/hosts 应包含 ${hostId}，实际 ${hosts.body}`)
    console.log(`[e2e:${label}] GET /api/hosts -> ${JSON.stringify(listed.map(host => host.hostId))}`)

    // 4) 走一条真实代理请求：GET 与 POST 各一条。
    const proxied = await requestJson({
      secure,
      port: ports.httpPort,
      path: `/h/${hostId}/hello?x=1`,
      headers: { cookie },
    }, cert)
    assert(proxied.status === 200, `代理 GET 应 200，实际 ${proxied.status}`)
    assert(proxied.body.startsWith('local:GET /hello?x=1'), `代理 GET body 异常: ${proxied.body}`)
    console.log(`[e2e:${label}] 代理 GET /h/${hostId}/hello -> 200 "${proxied.body}"`)

    const posted = await requestJson({
      secure,
      port: ports.httpPort,
      method: 'POST',
      path: `/h/${hostId}/echo`,
      headers: { cookie, 'content-type': 'text/plain' },
      body: 'from-e2e',
    }, cert)
    assert(posted.status === 200, `代理 POST 应 200，实际 ${posted.status}`)
    assert(posted.body.includes('from-e2e'), `代理 POST body 异常: ${posted.body}`)
    console.log(`[e2e:${label}] 代理 POST /h/${hostId}/echo -> 200 "${posted.body}"`)

    // 大消息：一次 POST 2 MiB+，跨多条 DATA 帧（每条 ≤ 1 MiB payload）双向传输。
    const bigBody = 'x'.repeat(2 * 1024 * 1024 + 123)
    const big = await requestJson({
      secure,
      port: ports.httpPort,
      method: 'POST',
      path: `/h/${hostId}/big`,
      headers: { cookie, 'content-type': 'text/plain' },
      body: bigBody,
    }, cert)
    const bigPrefix = 'local:POST /big '
    assert(big.status === 200, `大消息代理应 200，实际 ${big.status}`)
    assert(big.body.length === bigPrefix.length + bigBody.length,
      `大消息长度不符: ${big.body.length} != ${bigPrefix.length + bigBody.length}`)
    assert(big.body.startsWith(bigPrefix) && big.body.endsWith(bigBody.slice(-64)), '大消息内容损坏')
    console.log(`[e2e:${label}] 大消息 POST ${bigBody.length}B -> ${big.body.length}B 往返一致（DATA 自动切分）`)

    // 5) 断开：host 下线。
    link.disconnect()
    link = null
    await waitFor(() => hub.listHosts().length === 0, 5_000, 'connector 断开后 host 下线')
    const after = await requestJson({
      secure,
      port: ports.httpPort,
      path: '/api/hosts',
      headers: { cookie },
    }, cert)
    assert(JSON.parse(after.body).hosts.length === 0, '断开后 /api/hosts 应为空')
    console.log(`[e2e:${label}] 断开后 /api/hosts -> []`)
  } finally {
    try { link?.disconnect() } catch { /* ignore */ }
    await hub.stop()
    await target.close()
  }
  console.log(`[e2e:${label}] PASS`)
}

async function runTlsPhase({ certPath, keyPath }) {
  assert(certPath && keyPath, 'TLS 阶段需要 --cert 与 --key')
  assert(process.env.NODE_EXTRA_CA_CERTS, 'TLS 阶段需要 NODE_EXTRA_CA_CERTS（子进程由父进程设置）')
  const cert = await readFile(certPath, 'utf8')
  const key = await readFile(keyPath, 'utf8')
  await runPhase({ label: 'wss', secure: true, cert, key })
}

async function runMain() {
  console.log('[e2e] 阶段 1/2：http + ws://')
  await runPhase({ label: 'http', secure: false })

  console.log('[e2e] 阶段 2/2：https + wss://（hub 直接终止 TLS）')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-access-e2e-'))
  const certPath = join(dir, 'cert.pem')
  const keyPath = join(dir, 'key.pem')
  try {
    const generated = createSelfSignedCertificate({
      commonName: 'dsh-access-e2e',
      sans: ['dsh-access-e2e', 'localhost', '127.0.0.1'],
    })
    await writeFile(certPath, generated.certPem, 'utf8')
    await writeFile(keyPath, generated.keyPem, 'utf8')
    console.log(`[e2e] 自签证书写入临时目录 ${dir}（SAN 含 127.0.0.1）`)

    const code = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT, '--tls-phase', '--cert', certPath, '--key', keyPath], {
        env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath },
        stdio: 'inherit',
      })
      child.on('error', reject)
      child.on('exit', exitCode => resolve(exitCode ?? 1))
    })
    assert(code === 0, `TLS 阶段子进程退出码 ${code}`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  console.log('[e2e] PASS：http/ws 与 https/wss 均通过（hub 单进程、/agent WSS、无 TCP 隧道）')
}

const args = parseArgs(process.argv.slice(2))
if (args.tlsPhase) {
  runTlsPhase(args).catch(error => {
    console.error(`[e2e] TLS 阶段失败: ${error.stack ?? error.message}`)
    process.exitCode = 1
  })
} else {
  runMain().catch(error => {
    console.error(`[e2e] 失败: ${error.stack ?? error.message}`)
    process.exitCode = 1
  })
}
