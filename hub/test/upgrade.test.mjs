/**
 * upgrade（WebSocket 透传）测试：假 agent 收 OPEN → 回 OPEN_OK 101 → 双向 DATA。
 * 浏览器侧用原始 TCP socket，因为 hub 回的是原样 `HTTP/1.1 101`。
 */
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { after, before, test } from 'node:test'

import { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME, parseJson } from '../lib/mux.js'
import { createHub } from '../lib/server.js'

const PASSWORD = 'test-pass'
const AGENT_TOKEN = 'test-agent-token'
const HOST_ID = 'ws-host'
const WS_KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const WS_ACCEPT = 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='

let hub
let ports
let agent
let sessionCookie

function waitFor(predicate, timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      let value
      try {
        value = predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (value) return resolve(value)
      if (Date.now() > deadline) return reject(new Error('等待条件超时'))
      setTimeout(tick, 5)
    }
    tick()
  })
}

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

/** 原始 TCP 客户端：握手响应不经过 HTTP 解析器。 */
class RawClient {
  constructor(port, requestText, earlyBytes) {
    this.socket = netConnect({ host: '127.0.0.1', port })
    this.buffer = Buffer.alloc(0)
    this.closed = false
    this.error = null
    this.socket.on('data', chunk => { this.buffer = Buffer.concat([this.buffer, chunk]) })
    this.socket.on('error', error => { this.error = error })
    this.socket.on('close', () => { this.closed = true })
    const head = Buffer.from(requestText, 'utf8')
    this.socket.write(earlyBytes ? Buffer.concat([head, Buffer.from(earlyBytes)]) : head)
  }

  text() {
    return this.buffer.toString('latin1')
  }

  destroy() {
    this.socket.destroy()
  }
}

function handshakeRequest({ path = '/h/ws-host/api/remote.mux', cookie = sessionCookie, extra = {} } = {}) {
  const lines = [
    `GET ${path} HTTP/1.1`,
    'Host: 127.0.0.1:8787',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${WS_KEY}`,
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Protocol: dsh.v1',
  ]
  if (cookie) lines.push(`Cookie: ${cookie}`)
  for (const [name, value] of Object.entries(extra)) lines.push(`${name}: ${value}`)
  lines.push('', '')
  return lines.join('\r\n')
}

/** 解析原始响应头；头没到齐返回 null。 */
function parseHead(text) {
  const end = text.indexOf('\r\n\r\n')
  if (end < 0) return null
  const lines = text.slice(0, end).split('\r\n')
  const headers = {}
  for (const line of lines.slice(1)) {
    const index = line.indexOf(':')
    if (index > 0) headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
  }
  return { statusLine: lines[0], headers, rest: text.slice(end + 4) }
}

async function login() {
  const response = await request(ports.httpPort, {
    method: 'POST',
    path: '/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(PASSWORD)}`,
  })
  assert.equal(response.status, 303)
  const line = [].concat(response.headers['set-cookie'] ?? [])
    .find(value => value.startsWith('hub_session='))
  assert.ok(line, '响应里应包含 hub_session cookie')
  return line.split(';')[0]
}

class FakeAgent {
  constructor(socket) {
    this.socket = socket
    this.decoder = new FrameDecoder()
    this.frames = []
    this.waiters = []
    this.error = null
    this.closedPromise = new Promise(resolve => socket.once('close', resolve))

    socket.on('data', chunk => {
      let frames
      try {
        frames = this.decoder.push(chunk)
      } catch (error) {
        this.#fail(error)
        socket.destroy()
        return
      }
      for (const frame of frames) {
        const waiter = this.waiters.shift()
        if (waiter) {
          clearTimeout(waiter.timer)
          waiter.resolve(frame)
        } else {
          this.frames.push(frame)
        }
      }
    })
    socket.on('error', error => this.#fail(error))
    socket.on('close', () => this.#fail(new Error('agent 连接已关闭')))
  }

  static connect(port, hello) {
    const socket = netConnect({ host: '127.0.0.1', port })
    const agent = new FakeAgent(socket)
    socket.write(encodeJsonFrame(FRAME.HELLO, 0, hello))
    return agent
  }

  #fail(error) {
    if (!this.error) this.error = error
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }

  nextFrame(timeoutMs = 4_000) {
    if (this.frames.length > 0) return Promise.resolve(this.frames.shift())
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter)
          if (index >= 0) this.waiters.splice(index, 1)
          reject(new Error('等待 agent 帧超时'))
        }, timeoutMs),
      }
      waiter.timer.unref?.()
      this.waiters.push(waiter)
    })
  }

  async nextFrameOfType(type) {
    for (;;) {
      const frame = await this.nextFrame()
      if (frame.type === type) return frame
    }
  }

  sendFrame(type, streamId, payload) {
    this.socket.write(encodeFrame(type, streamId, payload))
  }

  sendJson(type, streamId, value) {
    this.socket.write(encodeJsonFrame(type, streamId, value))
  }

  destroy() {
    this.socket.destroy()
  }
}

before(async () => {
  hub = createHub({
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    secret: 'ws-test-secret',
    log: () => {},
  })
  ports = await hub.start({ httpPort: 0, tunnelPort: 0, host: '127.0.0.1' })
  agent = FakeAgent.connect(ports.tunnelPort, {
    token: AGENT_TOKEN,
    hostId: HOST_ID,
    name: 'ws 测试主机',
    version: '0.0.0-test',
  })
  const helloOk = await agent.nextFrameOfType(FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, HOST_ID)
  sessionCookie = await login()
})

after(async () => {
  agent?.destroy()
  await hub?.stop()
})

test('upgrade 101：握手头保留，101 原样写回浏览器，DATA 双向搬字节', async () => {
  const client = new RawClient(ports.httpPort, handshakeRequest())
  try {
    const open = await agent.nextFrameOfType(FRAME.OPEN)
    const payload = parseJson(open.payload)
    assert.equal(payload.upgrade, true)
    assert.equal(payload.method, 'GET')
    assert.equal(payload.path, '/api/remote.mux')
    assert.equal(payload.headers.upgrade, 'websocket')
    assert.equal(payload.headers.connection, 'Upgrade')
    assert.equal(payload.headers['sec-websocket-key'], WS_KEY)
    assert.equal(payload.headers['sec-websocket-version'], '13')
    assert.equal(payload.headers['sec-websocket-protocol'], 'dsh.v1')
    assert.match(payload.headers.cookie, /hub_session=/, 'cookie 应由 connector 换成 owner 会话')

    agent.sendJson(FRAME.OPEN_OK, open.streamId, {
      status: 101,
      upgrade: true,
      headers: {
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-accept': WS_ACCEPT,
        'sec-websocket-protocol': 'dsh.v1',
      },
    })

    const head = await waitFor(() => parseHead(client.text()))
    assert.equal(head.statusLine, 'HTTP/1.1 101 Switching Protocols')
    assert.equal(head.headers.upgrade, 'websocket')
    assert.equal(head.headers.connection, 'Upgrade')
    assert.equal(head.headers['sec-websocket-accept'], WS_ACCEPT)
    assert.equal(head.headers['sec-websocket-protocol'], 'dsh.v1')

    // 浏览器 → agent：原始字节。
    const clientBytes = Buffer.from([0x81, 0x05, 0x68, 0x65, 0x6c, 0x6c, 0x6f])
    client.socket.write(clientBytes)
    const upstreamData = await agent.nextFrameOfType(FRAME.DATA)
    assert.deepEqual(upstreamData.payload, clientBytes)

    // agent → 浏览器：原始字节。
    const serverBytes = Buffer.from('server-frame-bytes', 'utf8')
    agent.sendFrame(FRAME.DATA, open.streamId, serverBytes)
    await waitFor(() => parseHead(client.text())?.rest.includes('server-frame-bytes'))

    agent.sendFrame(FRAME.END, open.streamId)
    await waitFor(() => client.closed)
  } finally {
    client.destroy()
  }
})

test('upgrade head：101 之前客户端发的字节作为首块 DATA 转发，随后双向连通', async () => {
  const early = 'early-bytes-before-101'
  const client = new RawClient(ports.httpPort, handshakeRequest(), early)
  try {
    const open = await agent.nextFrameOfType(FRAME.OPEN)
    const firstData = await agent.nextFrameOfType(FRAME.DATA)
    assert.equal(firstData.streamId, open.streamId)
    assert.equal(firstData.payload.toString('utf8'), early)

    agent.sendJson(FRAME.OPEN_OK, open.streamId, {
      status: 101,
      upgrade: true,
      headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-accept': WS_ACCEPT },
    })
    const head = await waitFor(() => parseHead(client.text()))
    assert.equal(head.statusLine, 'HTTP/1.1 101 Switching Protocols')

    agent.sendFrame(FRAME.DATA, open.streamId, Buffer.from('pong', 'utf8'))
    await waitFor(() => parseHead(client.text())?.rest === 'pong')

    client.destroy()
    const close = await agent.nextFrameOfType(FRAME.CLOSE)
    assert.equal(close.streamId, open.streamId)
    assert.match(parseJson(close.payload).reason, /^client_/)
  } finally {
    client.destroy()
  }
})

test('upgrade 非 101：状态行写回浏览器并关闭，agent 收到 CLOSE', async () => {
  const client = new RawClient(ports.httpPort, handshakeRequest({ path: '/h/ws-host/api/remote.mux?denied=1' }))
  try {
    const open = await agent.nextFrameOfType(FRAME.OPEN)
    assert.equal(parseJson(open.payload).path, '/api/remote.mux?denied=1')

    agent.sendJson(FRAME.OPEN_OK, open.streamId, {
      status: 403,
      upgrade: true,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    })

    const head = await waitFor(() => parseHead(client.text()))
    assert.match(head.statusLine, /^HTTP\/1\.1 403 /)
    assert.notEqual(head.statusLine, 'HTTP/1.1 101 Switching Protocols')
    await waitFor(() => client.closed)

    const close = await agent.nextFrameOfType(FRAME.CLOSE)
    assert.equal(parseJson(close.payload).reason, 'upstream_not_101')
  } finally {
    client.destroy()
  }
})

test('upgrade 鉴权：未登录 401，host 不在线 502', async () => {
  const anonymous = new RawClient(ports.httpPort, handshakeRequest({ cookie: null }))
  try {
    const head = await waitFor(() => parseHead(anonymous.text()))
    assert.match(head.statusLine, /^HTTP\/1\.1 401 /)
    await waitFor(() => anonymous.closed)
  } finally {
    anonymous.destroy()
  }

  const missing = new RawClient(ports.httpPort, handshakeRequest({ path: '/h/not-online/api/remote.mux' }))
  try {
    const head = await waitFor(() => parseHead(missing.text()))
    assert.match(head.statusLine, /^HTTP\/1\.1 502 /)
    assert.match(Buffer.from(head.rest, 'latin1').toString('utf8'), /主机不在线/)
    await waitFor(() => missing.closed)
  } finally {
    missing.destroy()
  }
})

// 放在最后：这条会主动断开唯一的主机连接。
test('agent 断开：进行中的 upgrade 浏览器 socket 被销毁', async () => {
  const client = new RawClient(ports.httpPort, handshakeRequest())
  try {
    const open = await agent.nextFrameOfType(FRAME.OPEN)
    agent.sendJson(FRAME.OPEN_OK, open.streamId, {
      status: 101,
      upgrade: true,
      headers: { upgrade: 'websocket', connection: 'Upgrade', 'sec-websocket-accept': WS_ACCEPT },
    })
    const head = await waitFor(() => parseHead(client.text()))
    assert.equal(head.statusLine, 'HTTP/1.1 101 Switching Protocols')

    agent.destroy()
    await waitFor(() => client.closed)
  } finally {
    client.destroy()
  }
})
