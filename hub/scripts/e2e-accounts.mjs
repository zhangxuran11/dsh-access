#!/usr/bin/env node
/**
 * 账户 + token 端到端验收脚本（对着一个已经启动的 hub 跑）。
 *
 *   HUB_PASSWORD=admin-pass HUB_REGISTER_CODE=invite-e2e HUB_HTTP_PORT=18789 \
 *   HUB_DATA_DIR=$(mktemp -d) node hub/index.js
 *   E2E_BASE=http://127.0.0.1:18789 E2E_INVITE=invite-e2e node hub/scripts/e2e-accounts.mjs
 *
 * 覆盖：注册 → 登录 → 生成 token → 用 token 连 /agent → 本账户看到主机并能代理
 * → 另一个账户看不到 → 跨账户 /h/ 403。
 */
import { openAgentWs } from '../test/helpers/ws-client.mjs'
import { FRAME, parseJson } from '../lib/mux.js'

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:18789'
const INVITE = process.env.E2E_INVITE || 'invite-e2e'
const PORT = Number(new URL(BASE).port)
const HOST_ID = 'e2e-alice-host'
const ALICE = { username: 'e2e-alice', password: 'alice-pass-e2e' }
const BOB = { username: 'e2e-bob', password: 'bob-pass-e2e' }

async function req(path, { method = 'GET', body, form, cookie } = {}) {
  const headers = { accept: 'application/json' }
  if (cookie) headers.cookie = cookie
  let payload
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded'
    payload = new URLSearchParams(form).toString()
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const response = await fetch(`${BASE}${path}`, { method, headers, body: payload, redirect: 'manual' })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  const setCookie = response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie')
  return {
    status: response.status,
    location: response.headers.get('location'),
    cookie: setCookie ? setCookie.split(';')[0] : null,
    json,
    text,
  }
}

function mask(token) {
  return `${token.slice(0, 8)}…${token.slice(-4)}（长度 ${token.length}）`
}

async function main() {
  console.log(`[e2e] hub = ${BASE}`)

  // 1. 注册 alice（邀请码）
  const aliceReg = await req('/register', { method: 'POST', form: { ...ALICE, invite: INVITE } })
  if (aliceReg.status !== 303) throw new Error(`注册 alice 失败: ${aliceReg.status} ${aliceReg.text}`)
  const aliceCookie = aliceReg.cookie
  console.log(`[1] register alice -> ${aliceReg.status} ${aliceReg.location}，cookie=${aliceCookie ? '已种' : '缺失'}`)

  // 2. 用用户名 + 密码登录 alice
  const aliceLogin = await req('/login', { method: 'POST', form: ALICE })
  console.log(`[2] login alice -> ${aliceLogin.status} ${aliceLogin.location}，cookie=${aliceLogin.cookie ? '已种' : '缺失'}`)
  const me = await req('/api/me', { cookie: aliceCookie })
  console.log(`[3] GET /api/me -> ${me.status} ${me.text}`)

  // 3. 生成连接 token（明文只在这里出现一次）
  const created = await req('/api/tokens', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'e2e connector' },
  })
  if (created.status !== 201) throw new Error(`生成 token 失败: ${created.status} ${created.text}`)
  const token = created.json.value.token
  console.log(`[4] POST /api/tokens -> ${created.status} id=${created.json.value.id} token=${mask(token)}`)

  // 4. 用该 token 连 /agent（扮演 connector）
  const agent = await openAgentWs({ port: PORT, token, hostId: HOST_ID })
  if (agent.status !== undefined) throw new Error(`/agent 握手失败: ${agent.status} ${agent.body}`)
  agent.sendJsonFrame(FRAME.HELLO, 0, {
    token,
    hostId: HOST_ID,
    name: 'e2e alice 主机',
    version: '0.0.0-e2e',
  })
  const helloOk = await agent.nextMuxFrame()
  if (helloOk.type !== FRAME.HELLO_OK) throw new Error(`HELLO 失败: type=${helloOk.type}`)
  console.log(`[5] /agent HELLO_OK hostId=${parseJson(helloOk.payload).hostId}`)

  // 5. alice 能看到自己的主机，并能通过 /h/ 代理
  const aliceHosts = await req('/api/hosts', { cookie: aliceCookie })
  console.log(`[6] alice GET /api/hosts -> ${aliceHosts.status} ${aliceHosts.text}`)

  const proxyPending = fetch(`${BASE}/h/${HOST_ID}/hello`, {
    headers: { cookie: aliceCookie, accept: 'text/plain' },
  })
  const open = await agent.nextMuxFrame()
  if (open.type !== FRAME.OPEN) throw new Error(`代理未产生 OPEN: type=${open.type}`)
  agent.sendJsonFrame(FRAME.OPEN_OK, open.streamId, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  })
  agent.sendMuxFrame(FRAME.DATA, open.streamId, Buffer.from('hello from e2e alice host', 'utf8'))
  agent.sendMuxFrame(FRAME.END, open.streamId)
  const proxy = await proxyPending
  console.log(`[7] alice GET /h/${HOST_ID}/hello -> ${proxy.status} ${await proxy.text()}`)

  // 6. 注册 bob，确认隔离
  const bobReg = await req('/register', { method: 'POST', form: { ...BOB, invite: INVITE } })
  if (bobReg.status !== 303) throw new Error(`注册 bob 失败: ${bobReg.status} ${bobReg.text}`)
  const bobCookie = bobReg.cookie
  const bobHosts = await req('/api/hosts', { cookie: bobCookie })
  console.log(`[8] register bob -> ${bobReg.status}；bob GET /api/hosts -> ${bobHosts.status} ${bobHosts.text}`)

  const cross = await req(`/h/${HOST_ID}/`, { cookie: bobCookie })
  console.log(`[9] bob GET /h/${HOST_ID}/ -> ${cross.status} ${cross.text}`)
  if (cross.status !== 403) throw new Error(`跨账户访问应 403，实际 ${cross.status}`)

  // 7. 管理接口收尾：查看 token 列表 + 撤销
  const list = await req('/api/tokens', { cookie: aliceCookie })
  console.log(`[10] alice GET /api/tokens -> ${list.status} ${list.text}`)

  const revoked = await req('/api/tokens/revoke', {
    method: 'POST',
    cookie: aliceCookie,
    body: { id: created.json.value.id },
  })
  console.log(`[11] POST /api/tokens/revoke -> ${revoked.status} ${revoked.text}`)

  const denied = await openAgentWs({ port: PORT, token, hostId: 'e2e-revoked-host' })
  console.log(`[12] 撤销后 /agent 握手 -> ${denied.status} ${String(denied.body).trim()}`)
  if (denied.status !== 401) throw new Error(`撤销后握手应 401，实际 ${denied.status}`)

  agent.sendClose(1000, 'done')
  await agent.waitClose().catch(() => {})
  agent.destroy()
  console.log('[e2e] 全部通过')
}

main().catch(error => {
  console.error(`[e2e] 失败: ${error.stack ?? error.message}`)
  process.exit(1)
})
