import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { after, before, test } from 'node:test'

import { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME, parseJson } from '../lib/mux.js'
import { createHub } from '../lib/server.js'

const PASSWORD = 'test-pass'
const AGENT_TOKEN = 'test-agent-token'
const HOST_ID = 'h1'

let hub
let ports
let agent
let sessionCookie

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
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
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

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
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
    secret: 'test-session-secret',
    log: () => {},
  })
  ports = await hub.start({ httpPort: 0, tunnelPort: 0, host: '127.0.0.1' })
  agent = FakeAgent.connect(ports.tunnelPort, {
    token: AGENT_TOKEN,
    hostId: HOST_ID,
    name: '测试主机',
    version: '0.0.0-test',
  })
  const helloOk = await agent.nextFrameOfType(FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, HOST_ID)
})

after(async () => {
  agent?.destroy()
  await hub?.stop()
})

test('登录：成功 303 + hub_session，错误密码 401 且重渲染登录页', async () => {
  const ok = await request(ports.httpPort, {
    method: 'POST',
    path: '/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(PASSWORD)}`,
  })
  assert.equal(ok.status, 303)
  assert.equal(ok.headers.location, '/hosts')
  sessionCookie = cookieFrom(ok)
  assert.match(sessionCookie, /^hub_session=/)

  const bad = await request(ports.httpPort, {
    method: 'POST',
    path: '/login',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'password=wrong',
  })
  assert.equal(bad.status, 401)
  assert.match(bad.body, /密码不正确/)
})

test('JSON 登录：正确密码 200 + Set-Cookie，错误密码 401', async () => {
  const ok = await request(ports.httpPort, {
    method: 'POST',
    path: '/api/login',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(JSON.parse(ok.body), { ok: true })
  const setCookie = [].concat(ok.headers['set-cookie'] ?? []).join('\n')
  assert.match(setCookie, /(^|\n)hub_session=v1\.[^;]+; Path=\/; HttpOnly; SameSite=Lax/)
  sessionCookie = cookieFrom(ok)

  const bad = await request(ports.httpPort, {
    method: 'POST',
    path: '/api/login',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong' }),
  })
  assert.equal(bad.status, 401)
  assert.deepEqual(JSON.parse(bad.body), { ok: false, error: 'bad_password' })
  assert.equal(bad.headers['set-cookie'], undefined, '密码错误不应下发会话 cookie')

  const empty = await request(ports.httpPort, {
    method: 'POST',
    path: '/api/login',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  assert.equal(empty.status, 401)
})

test('/api/hosts：非 GET 405、未登录 401、带会话 200', async () => {
  const anonymous = await request(ports.httpPort, { path: '/api/hosts' })
  assert.equal(anonymous.status, 401)
  assert.deepEqual(JSON.parse(anonymous.body), { error: 'unauthorized' })

  const notGet = await request(ports.httpPort, {
    method: 'POST',
    path: '/api/hosts',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body: '{}',
  })
  assert.equal(notGet.status, 405)
  assert.equal(notGet.headers.allow, 'GET')
  assert.deepEqual(JSON.parse(notGet.body), { error: 'method_not_allowed' })

  const ok = await request(ports.httpPort, {
    path: '/api/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(JSON.parse(ok.body).hosts.map(host => host.hostId), [HOST_ID])
})

test('主机列表：显示 hostId、name、connectedAt 与打开链接', async () => {
  const response = await request(ports.httpPort, {
    path: '/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.equal(response.status, 200)
  assert.match(response.body, /测试主机/)
  assert.match(response.body, /h1/)
  assert.match(response.body, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.match(response.body, /href="\/h\/h1\/"/)
  assert.match(response.body, /打开/)
})

test('代理 GET：OPEN 路径正确，OPEN_OK + DATA + END 返回浏览器', async () => {
  const pending = request(ports.httpPort, {
    path: '/h/h1/',
    headers: { cookie: sessionCookie, 'x-test-header': 'kept' },
  })

  const open = await agent.nextFrameOfType(FRAME.OPEN)
  const openPayload = parseJson(open.payload)
  assert.equal(openPayload.method, 'GET')
  assert.equal(openPayload.path, '/')
  assert.equal(openPayload.headers['x-test-header'], 'kept')
  assert.equal(openPayload.headers.connection, undefined, 'connection 应被去掉')
  assert.equal(openPayload.headers['keep-alive'], undefined, 'keep-alive 应被去掉')

  agent.sendJson(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'set-cookie': ['sid=abc; Path=/; HttpOnly', 'theme=dark; Path=/'],
    },
  })
  agent.sendFrame(FRAME.DATA, open.streamId, Buffer.from(`hello from ${HOST_ID}`, 'utf8'))
  agent.sendFrame(FRAME.END, open.streamId)

  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body, 'hello from h1')
  assert.deepEqual(response.headers['set-cookie'], ['sid=abc; Path=/; HttpOnly', 'theme=dark; Path=/'])
})

test('代理 POST：请求体按 DATA/END 转发，逐跳头被去掉', async () => {
  const body = JSON.stringify({ ping: 1 })
  const pending = request(ports.httpPort, {
    method: 'POST',
    path: '/h/h1/api/echo?x=1',
    headers: { cookie: sessionCookie, 'content-type': 'application/json' },
    body,
  })

  const open = await agent.nextFrameOfType(FRAME.OPEN)
  const openPayload = parseJson(open.payload)
  assert.equal(openPayload.method, 'POST')
  assert.equal(openPayload.path, '/api/echo?x=1')
  assert.equal(openPayload.headers['content-type'], 'application/json')
  assert.equal(openPayload.headers['transfer-encoding'], undefined, 'transfer-encoding 应被去掉')
  assert.equal(openPayload.headers.upgrade, undefined, 'upgrade 应被去掉')

  let forwardedBody = ''
  for (;;) {
    const frame = await agent.nextFrame()
    if (frame.streamId !== open.streamId) continue
    if (frame.type === FRAME.DATA) forwardedBody += frame.payload.toString('utf8')
    else if (frame.type === FRAME.END) break
    else if (frame.type === FRAME.CLOSE) throw new Error('请求体转发被 CLOSE')
  }
  assert.equal(forwardedBody, body)

  agent.sendJson(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  agent.sendFrame(FRAME.DATA, open.streamId, Buffer.from(JSON.stringify({ echoed: forwardedBody }), 'utf8'))
  agent.sendFrame(FRAME.END, open.streamId)

  const response = await pending
  assert.equal(response.status, 200)
  assert.deepEqual(JSON.parse(response.body), { echoed: body })
})

test('未知 host：已登录也返回 502', async () => {
  const response = await request(ports.httpPort, {
    path: '/h/not-online/',
    headers: { cookie: sessionCookie },
  })
  assert.equal(response.status, 502)
  assert.match(response.body, /主机不在线/)
})

test('未登录：/h/* 与 /hosts 都返回 401', async () => {
  const proxy = await request(ports.httpPort, { path: '/h/h1/' })
  assert.equal(proxy.status, 401)

  const hosts = await request(ports.httpPort, { path: '/hosts' })
  assert.equal(hosts.status, 401)
})

test('agent 鉴权：token 不匹配收到 CLOSE auth_failed 并断开', async () => {
  const bad = FakeAgent.connect(ports.tunnelPort, {
    token: 'wrong-token',
    hostId: 'h2',
    name: 'bad',
    version: 'test',
  })
  const close = await bad.nextFrameOfType(FRAME.CLOSE)
  assert.equal(parseJson(close.payload).reason, 'auth_failed')
  await bad.closedPromise
  assert.equal(hub.listHosts().some(host => host.hostId === 'h1'), true, '原 host 不应受影响')
})

test('OPEN_OK 超时：hub 向 agent 发 CLOSE，浏览器收到 504', async () => {
  const slowHub = createHub({
    password: PASSWORD,
    agentToken: AGENT_TOKEN,
    secret: 'timeout-secret',
    log: () => {},
    openTimeoutMs: 150,
  })
  let slowAgent
  try {
    const slowPorts = await slowHub.start({ httpPort: 0, tunnelPort: 0, host: '127.0.0.1' })
    slowAgent = FakeAgent.connect(slowPorts.tunnelPort, {
      token: AGENT_TOKEN,
      hostId: 'slow',
      name: '慢主机',
      version: '0.0.0-test',
    })
    await slowAgent.nextFrameOfType(FRAME.HELLO_OK)

    const login = await request(slowPorts.httpPort, {
      method: 'POST',
      path: '/login',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `password=${encodeURIComponent(PASSWORD)}`,
    })
    const cookie = cookieFrom(login)

    const pending = request(slowPorts.httpPort, {
      path: '/h/slow/',
      headers: { cookie },
    })
    await slowAgent.nextFrameOfType(FRAME.OPEN)
    const close = await slowAgent.nextFrameOfType(FRAME.CLOSE)
    assert.equal(close.streamId, 1)
    assert.equal(parseJson(close.payload).reason, 'open_timeout')

    const response = await pending
    assert.equal(response.status, 504)
    assert.match(response.body, /上游超时/)
  } finally {
    slowAgent?.destroy()
    await slowHub.stop()
  }
})

test('同 hostId 新连接替换旧连接：旧连接收到 CLOSE replaced', async () => {
  const replacement = FakeAgent.connect(ports.tunnelPort, {
    token: AGENT_TOKEN,
    hostId: HOST_ID,
    name: '测试主机-2',
    version: '0.0.0-test',
  })
  const helloOk = await replacement.nextFrameOfType(FRAME.HELLO_OK)
  assert.equal(parseJson(helloOk.payload).hostId, HOST_ID)

  const close = await agent.nextFrameOfType(FRAME.CLOSE)
  assert.equal(close.streamId, 0)
  assert.equal(parseJson(close.payload).reason, 'replaced')
  await agent.closedPromise

  assert.deepEqual(hub.listHosts().map(host => host.hostId), [HOST_ID])
  agent = replacement
})

test('agent 断开：挂起请求回 502，主机列表进入空态', async () => {
  const pending = request(ports.httpPort, {
    path: '/h/h1/',
    headers: { cookie: sessionCookie },
  })
  await agent.nextFrameOfType(FRAME.OPEN)
  agent.destroy()

  const response = await pending
  assert.equal(response.status, 502)

  await waitFor(() => hub.listHosts().length === 0)
  const hosts = await request(ports.httpPort, {
    path: '/hosts',
    headers: { cookie: sessionCookie },
  })
  assert.equal(hosts.status, 200)
  assert.match(hosts.body, /当前没有在线主机/)
  assert.doesNotMatch(hosts.body, /href="\/h\/h1\/"/)
})
