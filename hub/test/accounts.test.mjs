/**
 * 账户体系 + 连接 token + 主机隔离测试。
 *
 * 每个测试用独立的临时 HUB_DATA_DIR（dataDir 选项），不会碰真实数据目录。
 */
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { FRAME, parseJson } from '../lib/mux.js'
import { createHub } from '../lib/server.js'
import { readConfig } from '../index.js'
import { openAgentWs } from './helpers/ws-client.mjs'

const BOOTSTRAP_USER = 'admin'
const BOOTSTRAP_PASSWORD = 'bootstrap-pass'
const LEGACY_AGENT_TOKEN = 'legacy-agent-token'
const INVITE = 'invite-code-123'
const ALICE = { username: 'alice', password: 'alice-password' }
const BOB = { username: 'bob', password: 'bob-password' }

let dataDir
let hub
let ports
let aliceCookie
let bobCookie
let adminCookie
/** 由 alice 生成、后面用于 /agent 的 token（明文只存在测试变量里）。 */
let aliceToken
let aliceTokenId
/** 主 WS agent：alice-host。 */
let aliceAgent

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
  const line = [].concat(response.headers['set-cookie'] ?? [])
    .find(value => value.startsWith('hub_session='))
  assert.ok(line, '响应里应包含 hub_session cookie')
  return line.split(';')[0]
}

function formBody(values) {
  return new URLSearchParams(values).toString()
}

async function formPost(path, values) {
  return request(ports.httpPort, {
    method: 'POST',
    path,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: formBody(values),
  })
}

async function register({ username, password, invite = INVITE }) {
  return formPost('/register', { username, password, invite })
}

async function login({ username, password }) {
  return formPost('/login', { username, password })
}

async function apiLogin({ username, password }) {
  const body = username === undefined ? { password } : { username, password }
  return request(ports.httpPort, {
    method: 'POST',
    path: '/api/login',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function apiJson(cookie, path, { method = 'GET', body } = {}) {
  const headers = { cookie, accept: 'application/json' }
  if (body !== undefined) headers['content-type'] = 'application/json'
  const response = await request(ports.httpPort, {
    method,
    path,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return {
    status: response.status,
    body: response.body ? JSON.parse(response.body) : null,
  }
}

async function createToken(cookie, name) {
  const response = await apiJson(cookie, '/api/tokens', { method: 'POST', body: { name } })
  assert.equal(response.status, 201, `生成 token 失败: ${JSON.stringify(response.body)}`)
  assert.equal(response.body.ok, true)
  return response.body.value
}

async function openOnlineAgent({ token, hostId, name = '测试主机' }) {
  const client = await openAgentWs({ port: ports.httpPort, token, hostId })
  assert.equal(client.status, undefined, `握手应成功，实际 ${client.status}: ${client.body}`)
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

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

async function accountsFile() {
  return JSON.parse(await readFile(join(dataDir, 'accounts.json'), 'utf8'))
}

function findAccount(data, username) {
  return data.accounts.find(account => account.username === username)
}

before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'dsh-access-hub-accounts-'))
  hub = createHub({
    password: BOOTSTRAP_PASSWORD,
    agentToken: LEGACY_AGENT_TOKEN,
    username: BOOTSTRAP_USER,
    registerCode: INVITE,
    dataDir,
    secret: 'accounts-test-secret',
    log: () => {},
  })
  ports = await hub.start({ httpPort: 0, tunnelPort: 0, host: '127.0.0.1' })

  // 引导账户可直接登录（老部署升级后的账户）。
  const admin = await login({ username: BOOTSTRAP_USER, password: BOOTSTRAP_PASSWORD })
  assert.equal(admin.status, 303)
  adminCookie = cookieFrom(admin)
})

after(async () => {
  aliceAgent?.destroy()
  await hub?.stop()
  await rm(dataDir, { recursive: true, force: true })
})

test('注册：邀请码错误 400 且不创建账户；页面可打开', async () => {
  const page = await request(ports.httpPort, { path: '/register' })
  assert.equal(page.status, 200)
  assert.match(page.body, /邀请码/)
  assert.match(page.body, /name="username"/)

  const bad = await register({ ...ALICE, invite: 'wrong-invite' })
  assert.equal(bad.status, 400)
  assert.match(bad.body, /邀请码不正确/)
  assert.equal(bad.headers['set-cookie'], undefined, '注册失败不应下发会话 cookie')

  const data = await accountsFile()
  assert.equal(findAccount(data, ALICE.username), undefined)
})

test('注册：邀请码正确 303 /account + cookie，密码只存 scrypt hash', async () => {
  const response = await register(ALICE)
  assert.equal(response.status, 303)
  assert.equal(response.headers.location, '/account')
  aliceCookie = cookieFrom(response)

  const me = await apiJson(aliceCookie, '/api/me')
  assert.equal(me.status, 200)
  assert.deepEqual(me.body, { ok: true, value: { username: ALICE.username } })

  const data = await accountsFile()
  const account = findAccount(data, ALICE.username)
  assert.ok(account, 'accounts.json 应包含新账户')
  assert.match(account.id, /^acc_/)
  assert.notEqual(account.hash, ALICE.password, '不应以明文保存密码')
  assert.match(account.hash ?? '', /^[0-9a-f]{64}$/)
  assert.match(account.salt, /^[0-9a-f]{32}$/)

  const text = await readFile(join(dataDir, 'accounts.json'), 'utf8')
  assert.equal(text.includes(ALICE.password), false, '数据文件里不能出现密码明文')
})

test('注册：重复用户名（大小写不敏感）返回 409', async () => {
  const duplicate = await register({ username: 'ALICE', password: 'another-password' })
  assert.equal(duplicate.status, 409)
  assert.match(duplicate.body, /用户名已被占用/)
  assert.equal(duplicate.headers['set-cookie'], undefined)
})

test('并发注册同一用户名：只有一个成功（另一个 409）', async () => {
  const racer = { username: 'racer', password: 'racer-password' }
  const [first, second] = await Promise.all([register(racer), register(racer)])
  assert.deepEqual([first.status, second.status].sort(), [303, 409])
  const data = await accountsFile()
  assert.equal(data.accounts.filter(account => account.username === 'racer').length, 1)
})

test('登录：正确凭据成功；错误密码/未知用户失败；旧 App 只发密码回退引导账户', async () => {
  const ok = await login(ALICE)
  assert.equal(ok.status, 303)
  assert.equal(ok.headers.location, '/hosts')

  const badPassword = await login({ username: ALICE.username, password: 'wrong-password' })
  assert.equal(badPassword.status, 401)
  assert.match(badPassword.body, /密码不正确/)

  const unknown = await login({ username: 'nobody', password: 'whatever' })
  assert.equal(unknown.status, 401)

  const apiOk = await apiLogin(ALICE)
  assert.equal(apiOk.status, 200)
  assert.deepEqual(JSON.parse(apiOk.body), { ok: true })

  const apiBad = await apiLogin({ username: ALICE.username, password: 'wrong-password' })
  assert.equal(apiBad.status, 401)
  assert.deepEqual(JSON.parse(apiBad.body), { ok: false, error: 'bad_password' })

  // 兼容：不带 username 的旧 App 请求落到引导账户。
  const legacy = await apiLogin({ password: BOOTSTRAP_PASSWORD })
  assert.equal(legacy.status, 200)
  const legacyCookie = cookieFrom(legacy)
  const me = await apiJson(legacyCookie, '/api/me')
  assert.deepEqual(me.body, { ok: true, value: { username: BOOTSTRAP_USER } })
})

test('账户页：未登录 401；登录后 200，含生成表单与只显示一次提示', async () => {
  const anonymous = await request(ports.httpPort, { path: '/account' })
  assert.equal(anonymous.status, 401)

  const page = await request(ports.httpPort, {
    path: '/account',
    headers: { cookie: aliceCookie },
  })
  assert.equal(page.status, 200)
  assert.match(page.body, /alice/)
  assert.match(page.body, /生成 token/)
  assert.match(page.body, /只显示一次/)
  assert.match(page.body, /fetch\('\/api\/tokens'/)
})

test('token：生成返回明文一次、列表不含明文；非法名 400；撤销后列表消失', async () => {
  const created = await createToken(aliceCookie, '家里的 MacBook')
  assert.match(created.token, /^dsh_[A-Za-z0-9_-]{32}$/)
  assert.match(created.id, /^tok_/)
  assert.equal(created.name, '家里的 MacBook')

  const list = await apiJson(aliceCookie, '/api/tokens')
  assert.equal(list.status, 200)
  assert.equal(list.body.ok, true)
  const tokenListItem = list.body.value.tokens.find(token => token.id === created.id)
  assert.ok(tokenListItem)
  assert.equal(tokenListItem.name, '家里的 MacBook')
  assert.equal(tokenListItem.lastUsedAt, null)
  assert.match(tokenListItem.createdAt, /\d{4}-\d{2}-\d{2}T/)
  assert.equal(list.body.value.tokens.some(token => token.token), false, '列表不能返回明文')
  assert.equal(JSON.stringify(list.body).includes(created.token), false, '列表响应不能包含明文')

  const data = await accountsFile()
  const account = findAccount(data, ALICE.username)
  const stored = account.tokens.find(token => token.id === created.id)
  assert.ok(stored)
  assert.match(stored.hash, /^[0-9a-f]{64}$/)
  assert.equal(stored.hash.includes(created.token), false)

  const invalid = await apiJson(aliceCookie, '/api/tokens', { method: 'POST', body: { name: '   ' } })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error, 'invalid_name')

  // 留一个给后续 /agent 测试用，再单独验证撤销。
  const toRevoke = await createToken(aliceCookie, '待撤销')
  const revoked = await apiJson(aliceCookie, '/api/tokens/revoke', {
    method: 'POST',
    body: { id: toRevoke.id },
  })
  assert.equal(revoked.status, 200)
  assert.deepEqual(revoked.body, { ok: true })
  const after = await apiJson(aliceCookie, '/api/tokens')
  assert.equal(after.body.value.tokens.some(token => token.id === toRevoke.id), false)

  aliceToken = created.token
  aliceTokenId = created.id
})

test('token 可用于 /agent：alice 能看到主机并能通过 /h/ 代理', async () => {
  aliceAgent = await openOnlineAgent({
    token: aliceToken,
    hostId: 'alice-host',
    name: 'alice 的主机',
  })

  await waitFor(async () => {
    const hosts = await apiJson(aliceCookie, '/api/hosts')
    return hosts.body.hosts.some(host => host.hostId === 'alice-host')
  })

  const hosts = await apiJson(aliceCookie, '/api/hosts')
  assert.deepEqual(hosts.body.hosts.map(host => host.hostId), ['alice-host'])

  // 真正走一遍 /h/ 代理，确认 token 连接的主机可被 alice 使用。
  const pending = request(ports.httpPort, {
    path: '/h/alice-host/hello?x=1',
    headers: { cookie: aliceCookie },
  })
  const open = await aliceAgent.nextMuxFrame()
  assert.equal(open.type, FRAME.OPEN)
  assert.equal(parseJson(open.payload).path, '/hello?x=1')
  aliceAgent.sendJsonFrame(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
  aliceAgent.sendMuxFrame(FRAME.DATA, open.streamId, Buffer.from('hi from alice-host', 'utf8'))
  aliceAgent.sendMuxFrame(FRAME.END, open.streamId)

  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.body, 'hi from alice-host')

  // 页面同样按账户渲染。
  const page = await request(ports.httpPort, {
    path: '/hosts',
    headers: { cookie: aliceCookie },
  })
  assert.equal(page.status, 200)
  assert.match(page.body, /alice 的主机/)
  assert.match(page.body, /href="\/h\/alice-host\/"/)
})

test('撤销后的 token 不能用于 /agent：握手 401', async () => {
  const temp = await createToken(aliceCookie, '一次性')
  const revoke = await apiJson(aliceCookie, '/api/tokens/revoke', {
    method: 'POST',
    body: { id: temp.id },
  })
  assert.equal(revoke.status, 200)

  const denied = await openAgentWs({
    port: ports.httpPort,
    token: temp.token,
    hostId: 'revoked-host',
  })
  assert.equal(denied.status, 401)
  assert.match(denied.body, /token/)
})

test('跨账户隔离：bob 看不到 alice 的主机，/h/ 返回 403', async () => {
  const bob = await register(BOB)
  assert.equal(bob.status, 303)
  bobCookie = cookieFrom(bob)

  const bobHosts = await apiJson(bobCookie, '/api/hosts')
  assert.equal(bobHosts.status, 200)
  assert.deepEqual(bobHosts.body.hosts, [])

  const bobPage = await request(ports.httpPort, {
    path: '/hosts',
    headers: { cookie: bobCookie },
  })
  assert.equal(bobPage.status, 200)
  assert.match(bobPage.body, /当前没有在线主机/)
  assert.doesNotMatch(bobPage.body, /alice-host/)

  const proxy = await request(ports.httpPort, {
    path: '/h/alice-host/',
    headers: { cookie: bobCookie },
  })
  assert.equal(proxy.status, 403)
  assert.match(proxy.body, /无权访问/)

  // 未登录仍然是 401，而不是 403。
  const anonymous = await request(ports.httpPort, { path: '/h/alice-host/' })
  assert.equal(anonymous.status, 401)

  // 不存在的 host 对 bob 仍是 502（不泄露其他账户的信息）。
  const missing = await request(ports.httpPort, {
    path: '/h/not-online/',
    headers: { cookie: bobCookie },
  })
  assert.equal(missing.status, 502)
})

test('lastUsedAt：token 握手后更新，列表可见', async () => {
  assert.ok(aliceTokenId)
  const list = await apiJson(aliceCookie, '/api/tokens')
  const token = list.body.value.tokens.find(item => item.id === aliceTokenId)
  assert.ok(token)
  assert.ok(token.lastUsedAt, '成功握手后 lastUsedAt 应被更新')
  assert.match(token.lastUsedAt, /\d{4}-\d{2}-\d{2}T/)
})

test('hostId 全局唯一：其他账户不能抢占同一 hostId', async () => {
  const bobToken = await createToken(bobCookie, 'bob 的连接')
  const second = await openAgentWs({ port: ports.httpPort, token: bobToken.token, hostId: 'alice-host' })
  assert.equal(second.status, undefined, 'WS 握手层应成功（账户 token 有效）')
  second.sendJsonFrame(FRAME.HELLO, 0, {
    token: bobToken.token,
    hostId: 'alice-host',
    name: '冒名主机',
    version: '0.0.0-test',
  })
  const close = await second.nextMuxFrame()
  assert.equal(close.type, FRAME.CLOSE)
  assert.equal(parseJson(close.payload).reason, 'host_id_taken')
  await second.waitClose()
  second.destroy()

  // alice 的主机仍在线，仍是 alice 的。
  const hosts = await apiJson(aliceCookie, '/api/hosts')
  assert.deepEqual(hosts.body.hosts.map(host => host.hostId), ['alice-host'])
  const bobHosts = await apiJson(bobCookie, '/api/hosts')
  assert.deepEqual(bobHosts.body.hosts, [])
})

test('兼容：HUB_AGENT_TOKEN 绑定引导账户，旧 connector 仍可上线', async () => {
  const legacyAgent = await openOnlineAgent({
    token: LEGACY_AGENT_TOKEN,
    hostId: 'legacy-host',
    name: '旧 connector',
  })
  try {
    await waitFor(async () => {
      const hosts = await apiJson(adminCookie, '/api/hosts')
      return hosts.body.hosts.some(host => host.hostId === 'legacy-host')
    })
    const adminHosts = await apiJson(adminCookie, '/api/hosts')
    assert.ok(adminHosts.body.hosts.some(host => host.hostId === 'legacy-host'))

    // 新账户看不到引导账户的主机。
    const aliceHosts = await apiJson(aliceCookie, '/api/hosts')
    assert.equal(aliceHosts.body.hosts.some(host => host.hostId === 'legacy-host'), false)

    const denied = await request(ports.httpPort, {
      path: '/h/legacy-host/',
      headers: { cookie: aliceCookie },
    })
    assert.equal(denied.status, 403)
  } finally {
    legacyAgent.sendClose(1000, 'done')
    await legacyAgent.waitClose().catch(() => {})
    legacyAgent.destroy()
  }
})

test('持久化：重启（同一 dataDir）后账户、密码、token 仍有效', async () => {
  await hub.accounts.flush()
  const restarted = createHub({
    password: BOOTSTRAP_PASSWORD,
    agentToken: LEGACY_AGENT_TOKEN,
    username: BOOTSTRAP_USER,
    registerCode: INVITE,
    dataDir,
    secret: 'accounts-test-secret-2',
    log: () => {},
  })
  try {
    const restartedPorts = await restarted.start({ httpPort: 0, tunnelPort: null, host: '127.0.0.1' })
    const loginResponse = await request(restartedPorts.httpPort, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ALICE),
    })
    assert.equal(loginResponse.status, 200)
    const cookie = cookieFrom(loginResponse)
    const tokens = await request(restartedPorts.httpPort, {
      path: '/api/tokens',
      headers: { cookie },
    })
    assert.equal(tokens.status, 200)
    const parsed = JSON.parse(tokens.body)
    assert.ok(parsed.value.tokens.some(token => token.id === aliceTokenId), 'token 元数据应从磁盘恢复')

    // 重启后 token 明文仍然可用（库里只有 hash，能查回来）。
    assert.equal(await restarted.accounts.authenticateToken(aliceToken) !== null, true)
  } finally {
    await restarted.stop()
  }
})

test('未登录的 API 都回 401（me/tokens/revoke）', async () => {
  assert.equal((await request(ports.httpPort, { path: '/api/me' })).status, 401)
  assert.equal((await request(ports.httpPort, { path: '/api/tokens' })).status, 401)
  assert.equal((await request(ports.httpPort, {
    method: 'POST',
    path: '/api/tokens',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'x' }),
  })).status, 401)
  assert.equal((await request(ports.httpPort, {
    method: 'POST',
    path: '/api/tokens/revoke',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'tok_x' }),
  })).status, 401)
})

test('配置：HUB_DATA_DIR / HUB_USERNAME / HUB_REGISTER_CODE 的默认值与覆盖', () => {
  const defaults = readConfig({ HUB_PASSWORD: 'pw' })
  assert.equal(defaults.username, 'admin')
  assert.equal(defaults.registerCode, '', '默认关闭注册')
  assert.equal(defaults.dataDir, join(homedir(), '.dsh-access-hub'))

  const custom = readConfig({
    HUB_DATA_DIR: dataDir,
    HUB_USERNAME: 'boss',
    HUB_PASSWORD: 'pw',
    HUB_REGISTER_CODE: 'invite-x',
  })
  assert.equal(custom.dataDir, dataDir)
  assert.equal(custom.username, 'boss')
  assert.equal(custom.registerCode, 'invite-x')
})
