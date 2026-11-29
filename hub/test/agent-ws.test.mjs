/**
 * `/agent` WSS 通道测试：握手、鉴权、mux 帧 ↔ 二进制消息、分片、ping/pong、
 * close 清理。整套测试 **不监听 TCP 隧道端口**（tunnelPort: null），
 * 证明生产形态（只有 https 端口）可以工作。
 */
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { after, before, test } from 'node:test'

import { encodeJsonFrame, FRAME, parseJson } from '../lib/mux.js'
import { createHub } from '../lib/server.js'
import { MAX_MESSAGE_BYTES, OPCODE, openAgentWs } from './helpers/ws-client.mjs'

const PASSWORD = 'test-pass'
const AGENT_TOKEN = 'test-agent-token'
const HOST_ID = 'ws-h1'

let hub
let ports
let sessionCookie
/** 主连接：其余测试共用（与被测 host 一一对应）。 */
let agent

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      method,
      path,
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

function cookieFrom(response) {
  const lines = [].concat(response.headers['set-cookie'] ?? [])
  const line = lines.find(value => value.startsWith('hub_session='))
  assert.ok(line, '响应里应包含 hub_session cookie')
  return line.split(';')[0]
}

async function login() {
  const response = await request(ports.httpPort, {
    method: 'POST',
    path: '/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(PASSWORD)}`,
  })
  assert.equal(response.status, 303)
  return cookieFrom(response)
}

async function openOnlineAgent({ hostId, name = 'ws 主机', token = AGENT_TOKEN } = {}) {
  const client = await openAgentWs({ port: ports.httpPort, token, hostId })
  assert.equal(client.status, undefined, '握手应成功（返回 WsClient 而不是状态码）')
  assert.ok(client instanceof Object && typeof client.sendMuxFrame === 'function')
  client.sendJsonFrame(FRAME.HELLO, 0, {
    token,
    hostId,
    name,
    version: '0.0.0-test',
  })
  const helloOk = await client.nextMuxFrame()
  assert.equal(helloOk.type, FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, hostId)
  return client
}

async function hostIds() {
  const response = await request(ports.httpPort, {
    path: '/api/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.equal(response.status, 200)
  return JSON.parse(response.body).hosts.map(host => host.hostId)
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

before(async () => {
  hub = createHub({
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    secret: 'agent-ws-test-secret',
    log: () => {},
  })
  // 关键：不监听 TCP 隧道端口。
  ports = await hub.start({ httpPort: 0, tunnelPort: null, host: '127.0.0.1' })
  sessionCookie = await login()
})

after(async () => {
  agent?.destroy()
  await hub?.stop()
})

test('不监听 TCP 时 hub 仍启动，/agent 握手成功并回正确的 Sec-WebSocket-Accept', async () => {
  assert.equal(ports.tunnelPort, null)
  assert.equal(ports.protocol, 'http')

  agent = await openOnlineAgent({ hostId: HOST_ID, name: 'ws 测试主机' })
  assert.match(agent.accept, /^[A-Za-z0-9+/]{27}=$/, 'Sec-WebSocket-Accept 应是 28 字符 base64')
  assert.deepEqual(await hostIds(), [HOST_ID])
})

test('一条二进制消息 = 一个 mux 帧：HELLO 解析成功，HELLO_OK 也单独成消息', async () => {
  // openOnlineAgent 已经证明 HELLO → HELLO_OK；这里再补一条 PING 帧，
  // 确认服务端把每个 mux 帧编码成一条独立的二进制消息。
  const stamp = Buffer.alloc(8)
  stamp.writeBigUInt64BE(BigInt(Date.now()))
  agent.sendMuxFrame(FRAME.PING, 0, stamp)
  const pong = await agent.nextMuxFrame()
  assert.equal(pong.type, FRAME.PONG)
  assert.equal(pong.streamId, 0)
  assert.deepEqual(pong.payload, stamp)
})

test('代理 POST 经 WS：OPEN/DATA/END 各是一条消息，响应 OPEN_OK/DATA/END 按帧回传', async () => {
  const body = 'hello-over-ws'
  const pending = request(ports.httpPort, {
    method: 'POST',
    path: '/h/ws-h1/api/echo?x=1',
    headers: { cookie: sessionCookie, 'content-type': 'text/plain' },
    body,
  })

  const open = await agent.nextMuxFrame()
  assert.equal(open.type, FRAME.OPEN)
  const openPayload = parseJson(open.payload)
  assert.equal(openPayload.method, 'POST')
  assert.equal(openPayload.path, '/api/echo?x=1')

  let forwarded = ''
  for (;;) {
    const frame = await agent.nextMuxFrame()
    if (frame.streamId !== open.streamId) continue
    if (frame.type === FRAME.DATA) forwarded += frame.payload.toString('utf8')
    else if (frame.type === FRAME.END) break
    else if (frame.type === FRAME.CLOSE) throw new Error('请求体转发被 CLOSE')
  }
  assert.equal(forwarded, body)

  agent.sendJsonFrame(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
  agent.sendMuxFrame(FRAME.DATA, open.streamId, Buffer.from(`echo:${forwarded}`, 'utf8'))
  agent.sendMuxFrame(FRAME.END, open.streamId)

  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body, 'echo:hello-over-ws')
})

test('upgrade 流经 WS agent：101 原样回写，DATA 双向搬原始字节', async () => {
  const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
  const WS_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='
  const browser = netConnect({ host: '127.0.0.1', port: ports.httpPort })
  let raw = Buffer.alloc(0)
  browser.on('data', chunk => { raw = Buffer.concat([raw, chunk]) })
  try {
    browser.write([
      'GET /h/ws-h1/api/remote.mux HTTP/1.1',
      `Host: 127.0.0.1:${ports.httpPort}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${WS_KEY}`,
      'Sec-WebSocket-Version: 13',
      'Sec-WebSocket-Protocol: dsh.v1',
      `Cookie: ${sessionCookie}`,
      '',
      '',
    ].join('\r\n'))

    const open = await agent.nextMuxFrame()
    assert.equal(open.type, FRAME.OPEN)
    const payload = parseJson(open.payload)
    assert.equal(payload.upgrade, true)
    assert.equal(payload.path, '/api/remote.mux')
    assert.equal(payload.headers.upgrade, 'websocket')
    assert.equal(payload.headers['sec-websocket-key'], WS_KEY)

    agent.sendJsonFrame(FRAME.OPEN_OK, open.streamId, {
      status: 101,
      upgrade: true,
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-accept': WS_ACCEPT,
        'sec-websocket-protocol': 'dsh.v1',
      },
    })
    await waitFor(() => raw.toString('latin1').includes('HTTP/1.1 101 Switching Protocols'))
    assert.match(raw.toString('latin1'), new RegExp(`sec-websocket-accept: ${WS_ACCEPT.replace(/[+/]/g, '\\$&')}`, 'i'))

    // 浏览器 → agent：WS 字节流原样进 mux DATA。
    const browserBytes = Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])
    browser.write(browserBytes)
    const upstream = await agent.nextMuxFrame()
    assert.equal(upstream.type, FRAME.DATA)
    assert.equal(upstream.streamId, open.streamId)
    assert.deepEqual(upstream.payload, browserBytes)

    // agent → 浏览器：mux DATA 原样写回 socket。
    agent.sendMuxFrame(FRAME.DATA, open.streamId, Buffer.from('server-frame-bytes', 'utf8'))
    await waitFor(() => raw.toString('latin1').includes('server-frame-bytes'))

    agent.sendMuxFrame(FRAME.END, open.streamId)
    await waitFor(() => browser.destroyed || browser.readableEnded)
  } finally {
    browser.destroy()
  }
})

test('鉴权失败：token 不匹配 / 缺 Authorization / hostId 非法都回 401 并断开', async () => {
  // 先放一台在线主机，确认失败的握手不会影响它。
  const keeper = await openOnlineAgent({ hostId: 'ws-auth-keep' })

  const badToken = await openAgentWs({
    port: ports.httpPort,
    token: 'wrong-token',
    hostId: 'h-bad',
  })
  assert.equal(badToken.status, 401)
  assert.match(badToken.body, /token/)

  const missing = await openAgentWs({ port: ports.httpPort, hostId: 'h-bad' })
  assert.equal(missing.status, 401)

  const badHostId = await openAgentWs({
    port: ports.httpPort,
    token: AGENT_TOKEN,
    hostId: '../evil',
  })
  assert.equal(badHostId.status, 401)
  assert.match(badHostId.body, /hostId/)

  const noHostId = await openAgentWs({ port: ports.httpPort, token: AGENT_TOKEN })
  assert.equal(noHostId.status, 401)

  assert.ok((await hostIds()).includes('ws-auth-keep'), '失败握手不应踢掉已在线主机')
  assert.ok((await hostIds()).includes(HOST_ID))

  keeper.sendClose(1000, 'done')
  await keeper.waitClose()
  await waitFor(async () => !(await hostIds()).includes('ws-auth-keep'))
})

test('/agent 的普通 GET（没有 Upgrade）回 426', async () => {
  const response = await request(ports.httpPort, { path: '/agent' })
  assert.equal(response.status, 426)
  assert.equal(response.headers.upgrade, 'websocket')
})

test('分片消息：HELLO 拆成 binary(FIN=0) + continuation(FIN=1) 仍能登记主机', async () => {
  const client = await openAgentWs({ port: ports.httpPort, token: AGENT_TOKEN, hostId: 'ws-frag' })
  const hello = encodeJsonFrame(FRAME.HELLO, 0, {
    token: AGENT_TOKEN,
    hostId: 'ws-frag',
    name: '分片主机',
    version: '0.0.0-test',
  })
  const cut = Math.floor(hello.byteLength / 2)
  client.sendFrame(OPCODE.BINARY, hello.subarray(0, cut), { fin: false })
  client.sendFrame(OPCODE.CONTINUATION, hello.subarray(cut), { fin: true })

  const helloOk = await client.nextMuxFrame()
  assert.equal(helloOk.type, FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, 'ws-frag')
  await waitFor(async () => (await hostIds()).includes('ws-frag'))

  // 分片控制帧之间还可以插 ping：服务端仍应回 pong。
  client.sendFrame(OPCODE.BINARY, hello.subarray(0, 4), { fin: false })
  client.sendPing(Buffer.from('mid-fragment-ping'))
  const pong = await client.nextFrame()
  assert.equal(pong.opcode, OPCODE.PONG)
  assert.equal(pong.payload.toString('utf8'), 'mid-fragment-ping')
  client.sendFrame(OPCODE.CONTINUATION, Buffer.alloc(0), { fin: true })

  // 收尾：发 close，等 hub 清理 host。
  client.sendClose(1000, 'done')
  assert.equal((await client.nextClose()).code, 1000)
  await client.waitClose()
  await waitFor(async () => !(await hostIds()).includes('ws-frag'))
  client.destroy()
})

test('ping → pong：WS 控制帧回显同一 payload', async () => {
  const payload = Buffer.from('ping-payload-123', 'utf8')
  agent.sendPing(payload)
  const pong = await agent.nextFrame()
  assert.equal(pong.opcode, OPCODE.PONG)
  assert.deepEqual(pong.payload, payload)
})

test('无状态码 close（1005）：回同样不带状态码的 close，并清理 host', async () => {
  // 真实客户端（undici）调用 ws.close() 不带参数时发的就是空 close，
  // 服务端不能回 1005（保留值），否则对端会以 "Invalid status code" 报错。
  const client = await openOnlineAgent({ hostId: 'ws-nocode' })
  await waitFor(async () => (await hostIds()).includes('ws-nocode'))

  client.sendClose(null)
  const closeFrame = await client.nextFrame()
  assert.equal(closeFrame.opcode, OPCODE.CLOSE)
  assert.equal(closeFrame.payload.byteLength, 0, '回显的 close 不应带状态码')
  await client.waitClose()
  await waitFor(async () => !(await hostIds()).includes('ws-nocode'))
})

test('close 清理：agent 发 close 后 hub 关闭 host 并收尾挂起的流', async () => {
  const client = await openOnlineAgent({ hostId: 'ws-close', name: '待关闭主机' })
  await waitFor(async () => (await hostIds()).includes('ws-close'))

  const pending = request(ports.httpPort, {
    path: '/h/ws-close/',
    headers: { cookie: sessionCookie },
  })
  await client.nextMuxFrame() // OPEN

  client.sendClose(1000, 'bye')
  const echoed = await client.nextClose()
  assert.equal(echoed.code, 1000)
  await client.waitClose()

  const response = await pending
  assert.equal(response.status, 502)
  await waitFor(async () => !(await hostIds()).includes('ws-close'))
  client.destroy()
})

test('连接异常断开（无 close 帧）：挂起请求回 502，host 下线', async () => {
  const client = await openOnlineAgent({ hostId: 'ws-drop' })
  const pending = request(ports.httpPort, {
    path: '/h/ws-drop/',
    headers: { cookie: sessionCookie },
  })
  await client.nextMuxFrame() // OPEN

  client.destroy() // 直接断 TCP，模拟 crash / 网络中断
  const response = await pending
  assert.equal(response.status, 502)
  await waitFor(async () => !(await hostIds()).includes('ws-drop'))
})

test('超大二进制消息：声明长度超过上限时以 1009 关闭', async () => {
  const client = await openAgentWs({ port: ports.httpPort, token: AGENT_TOKEN, hostId: 'ws-huge' })
  // 声明 1 MiB + 10（超过 MAX_MESSAGE_BYTES = 1 MiB payload + 9B 头）。
  // 帧头：0x82 | masked+127 | uint64 长度 | 4 字节掩码 = 14 字节；服务端
  // 读到长度字段就应拒绝，不必等 payload。
  const forged = Buffer.alloc(14)
  forged[0] = 0x82
  forged[1] = 0x80 | 127
  forged.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1), 2)
  forged.writeUInt32BE(0, 10)
  client.sendRaw(forged)

  const close = await client.nextClose()
  assert.equal(close.code, 1009)
  await client.waitClose()
  client.destroy()
  assert.ok(!(await hostIds()).includes('ws-huge'))
})
