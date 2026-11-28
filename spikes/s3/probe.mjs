/**
 * S3 probe — drives the spike listener on 127.0.0.1:57425 and records, for one
 * capability at a time, what a non-owner device Peer actually gets back.
 *
 * Everything goes through the same shared Fetch channel
 * (`createSharedFetchHandler('/api')`); `/as/<peer>/api/<endpoint>` selects which
 * PeerScope runs the request, so the only difference between the columns is the
 * principal + registered policy.
 *
 * Writes `../evidence/probe-results.json` and prints a compact verdict table.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = 'http://127.0.0.1:57425'
const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = join(HERE, 'evidence', 'probe-results.json')

/** One recorded observation. */
const results = []

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Wait until the spike listener answers the control plane. */
async function waitForServer(timeoutMs = 120000) {
  const started = Date.now()
  for (;;) {
    try {
      const response = await fetch(`${BASE}/_s3/control`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'peers' }),
      })
      if (response.ok) return await response.json()
    } catch {
      // not listening yet
    }
    if (Date.now() - started > timeoutMs) throw new Error('spike listener never became ready')
    await sleep(500)
  }
}

/** Build the Connection client-request envelope the RPC channel expects. */
function envelope(endpoint, args, rpcId) {
  return { type: 'client-request', rpcId, method: endpoint, payload: { args } }
}

/** POST one Remote endpoint as one Peer; returns status, body text and timing. */
async function call(peer, endpoint, args, { rpcId = `s3-${endpoint.replaceAll('/', '-')}-${Date.now()}` } = {}) {
  const started = Date.now()
  const response = await fetch(`${BASE}/as/${peer}/api/${endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope(endpoint, args, rpcId)),
  })
  const text = await response.text()
  return { status: response.status, text, ms: Date.now() - started, at: started, rpcId }
}

/** GET a raw path (exact Fetch routes, index, assets). */
async function get(peer, path) {
  const started = Date.now()
  const response = await fetch(`${BASE}/as/${peer}${path}`, { headers: { accept: '*/*' } })
  const text = await response.text()
  return { status: response.status, text, ms: Date.now() - started, at: started }
}

/** Control-plane call. */
async function control(op) {
  const started = Date.now()
  const response = await fetch(`${BASE}/_s3/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(op),
  })
  const json = await response.json()
  return { ...json, clientAt: started, clientDone: Date.now() }
}

/** Cut the injected access-snapshot assignment out of the single-line index HTML. */
function snapshotWindow(html) {
  const at = html.indexOf('__DSH_REMOTE_ACCESS__')
  if (at < 0) return '(no __DSH_REMOTE_ACCESS__ in index)'
  return html.slice(Math.max(0, at - 120), Math.min(html.length, at + 1400))
}

/** Reduce a Connection/gateway envelope to its verdict fields. */function verdict(body) {
  let json
  try {
    json = JSON.parse(body.text)
  } catch {
    return { raw: body.text.slice(0, 300), status: body.status }
  }
  const inner = json !== null && typeof json === 'object' && 'result' in json ? json.result : json
  if (inner !== null && typeof inner === 'object' && inner.ok === true) {
    return { status: body.status, ok: true, value: inner.value }
  }
  if (inner !== null && typeof inner === 'object' && inner.ok === false) {
    return {
      status: body.status,
      ok: false,
      code: inner.error?.code,
      reason: inner.error?.details?.reason,
      message: inner.error?.message,
      details: inner.error?.details,
    }
  }
  return { status: body.status, envelope: json }
}

/** Record one probe. */
function record(name, group, capability, expectation, request, response, note) {
  const entry = {
    name,
    group,
    capability,
    expectation,
    request,
    response: {
      status: response.status,
      ms: response.ms,
      body: response.text.length > 4000 ? `${response.text.slice(0, 4000)}…(truncated)` : response.text,
      verdict: response.verdict ?? verdict(response),
    },
    note,
  }
  results.push(entry)
  const v = entry.response.verdict
  const summary = v.ok === true
    ? `ok:${JSON.stringify(v.value ?? null).slice(0, 120)}`
    : v.ok === false
      ? `${String(v.code)} reason=${String(v.reason)}`
      : `status=${String(v.status)}`
  console.log(`[probe] ${name.padEnd(46)} ${String(entry.response.status).padEnd(3)} ${summary}`)
  return entry
}

/** The matrix rows: one capability repeated for each peer column. */
const CAPABILITIES = [
  {
    capability: '会话列表 session/list',
    endpoint: 'session/list',
    args: { _request: {} },
    expectRO: 'allow',
    expectRW: 'allow',
  },
  {
    capability: '读会话 session/events',
    endpoint: 'session/events',
    args: sessionId => ({ request: { address: { kind: 'session', sessionId }, maxMessages: 10 } }),
    expectRO: 'allow',
    expectRW: 'allow',
  },
  {
    capability: '读会话状态 session/state',
    endpoint: 'session/state',
    args: sessionId => ({ request: { sessionId } }),
    expectRO: 'allow',
    expectRW: 'allow',
  },
  {
    capability: '读会话投影 session/projections',
    endpoint: 'session/projections',
    args: sessionId => ({ request: { sessionId } }),
    expectRO: 'allow',
    expectRW: 'allow',
  },
  {
    capability: '发消息 session/prompt',
    endpoint: 'session/prompt',
    args: sessionId => ({
      request: {
        requestId: `s3-probe-${Date.now()}`,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: 's3 probe: this write must be refused for a read-only device' }],
      },
    }),
    expectRO: 'deny',
    expectRW: 'allow',
  },
  {
    capability: '新建会话 session/create',
    endpoint: 'session/create',
    args: () => ({ request: {} }),
    expectRO: 'deny',
    expectRW: 'allow',
  },
  {
    capability: '改标题 session/rename',
    endpoint: 'session/rename',
    args: sessionId => ({ request: { sessionId, title: `s3 renamed ${Date.now()}` } }),
    expectRO: 'deny',
    expectRW: 'allow',
  },
  {
    capability: '设置读 settings/describe',
    endpoint: 'settings/describe',
    args: () => ({}),
    expectRO: 'allow',
    expectRW: 'allow',
  },
  {
    capability: '设置写 settings/update',
    endpoint: 'settings/update',
    args: () => ({ ns: 's3-spike-not-a-namespace', patch: { probe: true } }),
    expectRO: 'deny',
    expectRW: 'handler',
  },
  {
    capability: '审批通道 $events',
    endpoint: '$events',
    args: () => ({}),
    expectRO: 'unclaimed',
    expectRW: 'unclaimed',
    peers: ['ro', 'answer'],
  },
  {
    capability: '等待会话 session/wait',
    endpoint: 'session/wait',
    args: sessionId => ({ request: { sessionId, timeoutMs: 200 } }),
    expectRO: 'allow',
    expectRW: 'allow',
  },
]

/** Run everything. */
async function main() {
  const peers = await waitForServer()
  console.log('[probe] peers', JSON.stringify(peers.peers, null, 2).slice(0, 1200))

  // ---- boot facts -------------------------------------------------------
  record('peers', 'boot', 'Peer 身份', 'info', {}, {
    status: 200, ms: 0, text: JSON.stringify(peers), verdict: { status: 200, info: true },
  })
  results.at(-1).response.verdict = { status: 200, peers: peers.peers, modes: peers.modes }

  // ---- snapshots before any grant --------------------------------------
  for (const as of ['ro', 'rw', 'guest', 'owner']) {
    const answer = await control({ op: 'snapshot', as })
    record(`snapshot(${as}) 初始`, 'ui', 'index 注入 / snapshotFor', 'shape probe', { op: 'snapshot', as }, {
      status: 200, ms: 0, text: JSON.stringify(answer),
      verdict: { status: 200, snapshot: answer.snapshot },
    })
  }

  // ---- setup: two Sessions created by the owner Peer --------------------
  const created = []
  for (const title of ['a', 'b']) {
    const response = await call('owner', 'session/create', { request: {} })
    const v = verdict(response)
    record(`owner 创建会话 ${title}`, 'setup', '会话创建（owner 旁路）', 'info',
      { request: {} }, response)
    if (v.ok === true) created.push(v.value.sessionId)
  }
  if (created.length === 0) {
    throw new Error('owner could not create a Session; the matrix needs one')
  }
  const [sessionA, sessionB] = [created[0], created[1] ?? created[0]]
  console.log('[probe] sessions', created)
  await control({ op: 'grantSession', sessionId: sessionA })
  if (created[1] !== undefined) await control({ op: 'grantSession', sessionId: sessionB })

  // Only sessionA is granted: drop the second grant again to prove resource
  // scoping, so re-grant just A on the control plane.
  const afterGrant = await control({ op: 'peers' })
  console.log('[probe] sessionIds', JSON.stringify(afterGrant.sessionIds))

  // ---- the matrix -------------------------------------------------------
  for (const cap of CAPABILITIES) {
    const peerKeys = cap.peers ?? ['ro', 'rw']
    for (const peerKey of peerKeys) {
      const args = typeof cap.args === 'function' ? cap.args(sessionA) : cap.args
      const response = await call(peerKey, cap.endpoint, args)
      const expectation = cap[`expect${peerKey === 'answer' ? 'RO' : peerKey.toUpperCase()}`] ?? 'info'
      record(
        `${peerKey} × ${cap.capability}`,
        'matrix',
        cap.capability,
        expectation,
        { endpoint: cap.endpoint, args },
        response,
        peerKey === 'answer' ? '非 owner 但 interactions=answer' : undefined,
      )
    }
  }

  // ---- resource scoping: a Session that was NOT granted ------------------
  const scoped = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: 's3-never-granted' }, maxMessages: 5 },
  })
  record('ro × 未授权会话 session/events', 'matrix', '资源级隔离', 'deny', {
    endpoint: 'session/events', args: { address: { kind: 'session', sessionId: 's3-never-granted' } },
  }, scoped)

  // ---- list filtering coupling -----------------------------------------
  const listBefore = await call('ro', 'session/list', { _request: {} })
  record('ro × session/list（含 session 角色 action）', 'matrix', '列表过滤', 'allow', { _request: {} }, listBefore)
  await control({ op: 'setSessionRoleKeepsList', value: false })
  const listWithout = await call('ro', 'session/list', { _request: {} })
  record('ro × session/list（session 角色去掉 session/list）', 'matrix', '列表过滤耦合', 'allow-but-empty',
    { _request: {} }, listWithout)
  const eventsStill = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: sessionA }, maxMessages: 5 },
  })
  record('ro × session/events（session/list 被移除后仍可读）', 'matrix', '列表过滤耦合', 'allow',
    { endpoint: 'session/events' }, eventsStill)
  await control({ op: 'setSessionRoleKeepsList', value: true })

  // ---- list filtering: owner sees all rows, the device only granted ones --
  const roList = await call('ro', 'session/list', { _request: {} })
  const ownerList = await call('owner', 'session/list', { _request: {} })
  const roIds = (verdict(roList).value?.items ?? []).map(item => item.sessionId)
  const ownerIds = (verdict(ownerList).value?.items ?? []).map(item => item.sessionId)
  record('ro/owner × session/list 行数对比', 'matrix', '列表过滤', 'ro 只含已授权会话',
    { endpoint: 'session/list' }, roList,
    `owner 行数=${String(ownerIds.length)}，ro 行数=${String(roIds.length)}；`
    + `ro 未见到的行=${JSON.stringify(ownerIds.filter(id => !roIds.includes(id)))}`)

  // ---- create with an explicit sessionId is a session-resource action ----
  const freshId = `session-s3-fresh-${String(Date.now())}`
  const createFresh = await call('rw', 'session/create', { request: { sessionId: freshId } })
  record('rw × session/create(显式新 id)', 'matrix', '资源解析：create 带 id', 'deny', {
    endpoint: 'session/create', args: { request: { sessionId: freshId } },
  }, createFresh, 'session 资源 = 客户端挑的新 id，没有 binding 可指它')
  const createGranted = await call('rw', 'session/create', { request: { sessionId: sessionA } })
  record('rw × session/create(已授权 id)', 'matrix', '资源解析：create 带 id', 'deny', {
    endpoint: 'session/create', args: { request: { sessionId: sessionA } },
  }, createGranted, 'session 角色没有列 session/create，因此即便资源已授权也拒绝')

  // Same call with `session/create` added to the *session* role: if it now reaches
  // the handler, the previous denial came from the resource, not from the global role.
  await control({ op: 'setExtraSessionActions', actions: ['session/create'] })
  const createGrantedAction = await call('rw', 'session/create', { request: { sessionId: sessionA } })
  record('rw × session/create(已授权 id + session 角色加 create)', 'matrix', '资源解析：create 带 id', 'handler', {
    endpoint: 'session/create', args: { request: { sessionId: sessionA } },
  }, createGrantedAction, '若到达 handler 则证明前一次拒绝来自 session 资源的 action 列表')
  await control({ op: 'setExtraSessionActions', actions: [] })

  // The Session created above has a *new* id, which no binding names: the creator
  // immediately loses access to what it just created.
  const deviceCreated = verdict(createGrantedAction).value?.sessionId
  if (typeof deviceCreated === 'string') {
    const readBack = await call('rw', 'session/events', {
      request: { address: { kind: 'session', sessionId: deviceCreated }, maxMessages: 5 },
    })
    record('rw × 读自己刚创建的会话', 'matrix', '创建后的授权缺口', 'deny', {
      endpoint: 'session/events', args: { address: { kind: 'session', sessionId: deviceCreated } },
    }, readBack, `设备创建的会话 ${deviceCreated} 不在 bindings 里`)
    const listAfterCreate = await call('rw', 'session/list', { _request: {} })
    const ids = (verdict(listAfterCreate).value?.items ?? []).map(item => item.sessionId)
    record('rw × session/list 是否含刚创建的会话', 'matrix', '创建后的授权缺口', 'allow-but-without-new-row',
      { endpoint: 'session/list' }, listAfterCreate,
      `包含刚创建的会话=${String(ids.includes(deviceCreated))}`)
  }

  // ---- no policy at all ------------------------------------------------
  const guestList = await call('guest', 'session/list', { _request: {} })
  record('guest × session/list（无 policy）', 'matrix', '无 policy 基线', 'deny', { _request: {} }, guestList)

  // ---- exact Fetch routes (control) ------------------------------------
  for (const peerKey of ['ro', 'owner']) {
    const response = await get(peerKey, `/api/session.export?sessionId=${encodeURIComponent(sessionA)}`)
    record(`${peerKey} × exact route GET /api/session.export`, 'exact', '文件类 exact Fetch route', 'ro=403',
      { path: '/api/session.export' }, response)
  }
  for (const peerKey of ['ro', 'owner']) {
    const response = await get(peerKey, `/api/file?path=${encodeURIComponent('C:\\Windows\\win.ini')}`)
    record(`${peerKey} × exact route GET /api/file`, 'exact', '文件类 exact Fetch route', 'ro=403',
      { path: '/api/file' }, response)
  }
  const unclaimed = await call('ro', 'does.not.exist', {})
  record('ro × 未认领 endpoint', 'exact', '路由对照', '404', { endpoint: 'does.not.exist' }, unclaimed)

  // ---- index injection --------------------------------------------------
  for (const peerKey of ['ro', 'rw', 'guest', 'owner']) {
    const response = await get(peerKey, '/')
    const line = snapshotWindow(response.text)
    record(`index(${peerKey}) __DSH_REMOTE_ACCESS__`, 'ui', 'index 注入', 'shape', { path: '/' }, {
      status: response.status,
      ms: response.ms,
      text: line,
      verdict: { status: response.status, line, bytes: response.text.length },
    })
  }

  // ---- a stream endpoint over the unary HTTP bridge ---------------------
  for (const peerKey of ['ro', 'rw']) {
    const started = Date.now()
    let outcome
    try {
      const response = await fetch(`${BASE}/as/${peerKey}/api/session/follow`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(envelope('session/follow',
          { request: { address: { kind: 'session', sessionId: sessionA } } }, `s3-follow-${peerKey}`)),
        signal: AbortSignal.timeout(5000),
      })
      outcome = { status: response.status, ms: Date.now() - started, text: await response.text() }
    } catch (error) {
      outcome = { status: 0, ms: Date.now() - started, text: `client error: ${String(error)}` }
    }
    record(`${peerKey} × 流式 session/follow`, 'stream', '流式端点走共享 Fetch', 'record failure mode',
      { endpoint: 'session/follow' }, outcome)
  }

  // ---- approval answerer: $events/result -------------------------------
  for (const peerKey of ['answer', 'owner']) {
    const response = await call(peerKey, '$events/result', {
      eventId: 's3-probe-event', result: { kind: 'allow' },
    })
    record(`${peerKey} × $events/result`, 'approval', '审批决定', 'non-owner refused', {
      endpoint: '$events/result', args: { eventId: 's3-probe-event', result: { kind: 'allow' } },
    }, response)
  }

  // ---- revocation immediacy --------------------------------------------
  const before = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: sessionA }, maxMessages: 5 },
  })
  record('ro × session/events 撤销前', 'revocation', '撤销时效', 'allow', {}, before)

  const revoke = await control({ op: 'setMode', kind: 'device-ro', mode: 'revoked' })
  const revokedAt = revoke.clientDone
  const after = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: sessionA }, maxMessages: 5 },
  })
  record('ro × session/events 撤销后第一次调用', 'revocation', '撤销时效', 'deny', {}, after,
    `control 返回 clientDone=${String(revokedAt)}；本请求发出 at=${String(after.at)}；`
    + `撤销→拒绝响应=${String(after.at + after.ms - revokedAt)} ms（客户端往返 ${String(after.ms)} ms）`)

  const listAfterRevoke = await call('ro', 'session/list', { _request: {} })
  record('ro × session/list 撤销后', 'revocation', '撤销时效', 'deny', {}, listAfterRevoke)

  const snapshotRevoked = await control({ op: 'snapshot', as: 'ro' })
  record('snapshot(ro) 撤销后', 'revocation', '快照随授权消失', 'grants empty',
    { op: 'snapshot' }, {
      status: 200, ms: 0, text: JSON.stringify(snapshotRevoked),
      verdict: { status: 200, snapshot: snapshotRevoked.snapshot },
    })

  const indexRevoked = await get('ro', '/')
  const revokedLine = snapshotWindow(indexRevoked.text)
  record('index(ro) 撤销后注入行', 'revocation', 'index 注入随授权变化', 'grants empty', { path: '/' }, {
    status: indexRevoked.status, ms: indexRevoked.ms, text: revokedLine,
    verdict: { status: indexRevoked.status, line: revokedLine },
  })

  // revoke without invalidate(): decide() must still refuse on the next call
  await control({ op: 'setMode', kind: 'device-ro', mode: 'readonly' })
  const restored = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: sessionA }, maxMessages: 5 },
  })
  record('ro × session/events 恢复后', 'revocation', '撤销时效', 'allow', {}, restored)

  await control({ op: 'setMode', kind: 'device-ro', mode: 'revoked', invalidate: false })
  const noInvalidate = await call('ro', 'session/events', {
    request: { address: { kind: 'session', sessionId: sessionA }, maxMessages: 5 },
  })
  record('ro × session/events 撤销但未 invalidate', 'revocation', 'decide() 每次重读 bindings', 'deny',
    {}, noInvalidate, '只有快照推送依赖 invalidate()')
  await control({ op: 'setMode', kind: 'device-ro', mode: 'readonly' })

  // ---- final snapshots for the UI section -------------------------------
  for (const as of ['ro', 'rw']) {
    const answer = await control({ op: 'snapshot', as })
    record(`snapshot(${as}) 最终`, 'ui', 'snapshotFor 形状', 'shape', { op: 'snapshot', as }, {
      status: 200, ms: 0, text: JSON.stringify(answer),
      verdict: { status: 200, snapshot: answer.snapshot },
    })
  }

  await mkdir(dirname(OUT), { recursive: true })
  await writeFile(OUT, `${JSON.stringify({
    base: BASE,
    recordedAt: new Date().toISOString(),
    sessions: { sessionA, sessionB, all: created },
    peers: peers.peers,
    results,
  }, null, 2)}\n`, 'utf8')
  console.log(`[probe] wrote ${OUT} (${String(results.length)} records)`)

  // ---- verdict table ----------------------------------------------------
  const pad = (value, width) => String(value).padEnd(width)
  console.log('\n=== S3 matrix ===')
  console.log(`${pad('probe', 48)}${pad('status', 8)}${pad('ok', 6)}${pad('code', 24)}reason`)
  for (const entry of results) {
    const v = entry.response.verdict ?? {}
    console.log(`${pad(entry.name, 48)}${pad(entry.response.status, 8)}${pad(String(v.ok), 6)}${pad(String(v.code ?? ''), 24)}${String(v.reason ?? '')}`)
  }
  const mismatches = results.filter((entry) => {
    if (entry.group !== 'matrix') return false
    const v = entry.response.verdict ?? {}
    const allowed = v.ok === true
    const denied = v.ok === false && v.code === 'remote-access/denied'
    if (entry.expectation === 'allow') return !allowed
    if (entry.expectation === 'deny') return !denied
    if (entry.expectation === 'handler') return v.code === 'remote-access/denied'
    if (entry.expectation === 'allow-but-empty') return !allowed
    if (entry.expectation === 'unclaimed') return entry.response.status !== 404
    if (entry.expectation === 'allow-but-without-new-row') return !allowed
    return false
  })
  console.log(`\n[probe] matrix expectations that did NOT hold: ${String(mismatches.length)}`)
  for (const entry of mismatches) {
    console.log(`  - ${entry.name}: expected ${entry.expectation}, got ${JSON.stringify(entry.response.verdict)}`)
  }
}

main().catch(async (error) => {
  console.error('[probe] FAILED', error)
  await mkdir(dirname(OUT), { recursive: true }).catch(() => {})
  await writeFile(OUT, `${JSON.stringify({ error: String(error?.stack ?? error), results }, null, 2)}\n`, 'utf8')
    .catch(() => {})
  process.exitCode = 1
})
