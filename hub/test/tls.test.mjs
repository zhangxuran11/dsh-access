/**
 * hub 直接终止 TLS 的测试：`node:https` 建 server，同一套路由与 `/agent`
 * 同时服务 `https://` 与 `wss://`，且不监听 TCP 隧道端口。
 *
 * 证书用 node:crypto 现场自签（机器上没有 openssl），复用 connector 的
 * `lib/selfsigned.js`——**只是测试期的工具复用**，hub 运行时不依赖 connector。
 */
import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { after, before, test } from 'node:test'

import { FRAME, parseJson } from '../lib/mux.js'
import { createHub } from '../lib/server.js'
import { openAgentWs } from './helpers/ws-client.mjs'

const PASSWORD = 'tls-pass'
const AGENT_TOKEN = 'tls-agent-token'
const HOST_ID = 'tls-host'

let hub
let ports
let certPem
let sessionCookie

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
      ca: certPem, // 只有信任这张自签证书的连接才成功——证明 TLS 校验是开着的
      headers: { ...headers, connection: 'close' },
    }, res => {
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

before(async () => {
  let selfsigned
  try {
    selfsigned = await import('../../connector/lib/selfsigned.js')
  } catch {
    selfsigned = null
  }
  if (!selfsigned) return
  const generated = selfsigned.createSelfSignedCertificate({
    commonName: 'dsh-access-hub-test',
    sans: ['dsh-access-hub-test', 'localhost', '127.0.0.1'],
  })
  certPem = generated.certPem

  hub = createHub({
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    secret: 'tls-test-secret',
    tls: { cert: generated.certPem, key: generated.keyPem },
    log: () => {},
  })
  ports = await hub.start({ httpPort: 0, tunnelPort: null, host: '127.0.0.1' })
})

after(async () => {
  await hub?.stop()
})

test('启用 TLS：https 服务启动且不监听 TCP 隧道', t => {
  if (!certPem) return t.skip('无法加载 connector/lib/selfsigned.js，跳过 TLS 测试')
  assert.equal(ports.protocol, 'https')
  assert.equal(ports.tunnelPort, null)
})

test('https 登录 + /api/hosts 走同一套路由', async t => {
  if (!certPem) return t.skip('无证书')
  const login = await request(ports.httpPort, {
    method: 'POST',
    path: '/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(PASSWORD)}`,
  })
  assert.equal(login.status, 303)
  const line = [].concat(login.headers['set-cookie'] ?? [])
    .find(value => value.startsWith('hub_session='))
  assert.ok(line, 'https 登录应下发会话 cookie')
  sessionCookie = line.split(';')[0]

  const hosts = await request(ports.httpPort, {
    path: '/api/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.equal(hosts.status, 200)
  assert.deepEqual(JSON.parse(hosts.body).hosts, [])
})

test('wss /agent：TLS 上完成握手、HELLO 与代理流', async t => {
  if (!certPem) return t.skip('无证书')
  const agent = await openAgentWs({
    port: ports.httpPort,
    token: AGENT_TOKEN,
    hostId: HOST_ID,
    tls: { ca: certPem },
  })
  assert.ok(typeof agent.sendMuxFrame === 'function', 'wss 握手应成功')
  agent.sendJsonFrame(FRAME.HELLO, 0, {
    token: AGENT_TOKEN,
    hostId: HOST_ID,
    name: 'TLS 主机',
    version: '0.0.0-test',
  })
  const helloOk = await agent.nextMuxFrame()
  assert.equal(helloOk.type, FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, HOST_ID)

  const hosts = await request(ports.httpPort, {
    path: '/api/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.deepEqual(JSON.parse(hosts.body).hosts.map(host => host.hostId), [HOST_ID])

  // 走一条完整代理请求，证明 wss 上仍复用同一套流逻辑。
  const pending = request(ports.httpPort, {
    path: `/h/${HOST_ID}/hello`,
    headers: { cookie: sessionCookie },
  })
  const open = await agent.nextMuxFrame()
  assert.equal(open.type, FRAME.OPEN)
  assert.equal(parseJson(open.payload).path, '/hello')
  agent.sendJsonFrame(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
  agent.sendMuxFrame(FRAME.DATA, open.streamId, Buffer.from('https + wss ok', 'utf8'))
  agent.sendMuxFrame(FRAME.END, open.streamId)

  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body, 'https + wss ok')

  agent.destroy()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(hub.listHosts(), [])
})
