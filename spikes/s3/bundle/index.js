/**
 * S3 spike bundle — "can a non-owner device Peer plus a two-tier policy express
 * and enforce read-only / read-write access?" (DSH 0.2.2-rc.5)
 *
 * Derived from `spikes/s1/bundle/index.js` path B: one shared-channel listener on
 * `ctx.connection.createSharedFetchHandler('/api')`, `ctx.webServer.renderIndex`
 * for `/`, `ctx.webServer.readResource` for static assets. Additions here:
 *
 *  - several non-owner Peers (`device-ro`, `device-rw`, `device-guest`) plus one
 *    owner setup Peer and one non-owner Peer with `interactions: 'answer'`;
 *  - one policy per kind, whose `bindings()` read the mutable `state` below, so a
 *    control call can revoke / restore without touching registered policies;
 *  - `/as/<peer>/...` routes that run the same request as a chosen Peer;
 *  - `POST /_s3/control` for snapshot reads, mode switches, revocation and grants;
 *  - every `/api` call appended to `evidencePath` as JSON.
 *
 * No authentication on this listener: S3 assumes "the connector already
 * authenticated the device", identical to S1 path B. Bind loopback only.
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 's3-spike'
export const inject = ['webServer', 'connection']

const HOST = '127.0.0.1'
const PORT = 57425

/** Endpoint actions a read-only device may use on the `global` resource. */
const READ_GLOBAL = [
  'session/list',
  'session/search',
  'session/control',
  'session/modelCatalog',
  'session/canOpenWorkspacePath',
  'settings/describe',
]

/** Endpoint actions a read-only device may use on one `session` resource. */
const READ_SESSION = [
  'session/list',
  'session/search',
  'session/control',
  'session/events',
  'session/page',
  'session/state',
  'session/projections',
  'session/observeEvent',
  'session/observeProjections',
  'session/observeState',
  'session/wait',
  'session/follow',
  'session/attachment',
]

/** Write actions the read-write tier adds on `global`. */
const WRITE_GLOBAL = [
  'session/create',
  'settings/update',
  'settings/replace',
  'settings/mutate',
  'settings/openSettingsDocument',
]

/** Write actions the read-write tier adds on one `session` resource. */
const WRITE_SESSION = [
  'session/prompt',
  'session/rename',
  'session/fork',
  'session/updateQueue',
  'session/cancel',
  'session/selectModel',
]

/**
 * Mutable authorization state read by every `bindings()` call.
 *
 * `modes` is the two-tier switch (`readonly` | `readwrite` | `revoked`); a new
 * control call mutates it, and the next `decide()` sees it because the service
 * calls `bindings()` once per decision (remote-access README).
 */
const state = {
  modes: { 'device-ro': 'readonly', 'device-rw': 'readwrite', 'device-guest': 'revoked' },
  /** Session resources the read tiers are bound to; filled once a Session exists. */
  sessionIds: [],
  /** When false the `session` role omits `session/list`, showing the list filter coupling. */
  sessionRoleKeepsList: true,
  /** Extra endpoint actions appended to the `session` role at control time (role-granularity probes). */
  extraSessionActions: [],
  peers: {},
  records: [],
  evidencePath: '',
}

/** Uniform log prefix so the boot job output is greppable. */
function log(...args) {
  console.log('[s3]', ...args)
}

/** Serialize evidence writes so concurrent probes cannot interleave. */
let evidenceChain = Promise.resolve()

/** Append one record to the evidence file (best effort, never throws into a request). */
function record(entry) {
  state.records.push(entry)
  if (state.evidencePath === '') return
  const payload = `${JSON.stringify({ records: state.records }, null, 2)}\n`
  evidenceChain = evidenceChain
    .then(() => mkdir(dirname(state.evidencePath), { recursive: true }))
    .then(() => writeFile(state.evidencePath, payload, 'utf8'))
    .catch(error => log('evidence write failed', String(error)))
}

/** Find the shipped frontend index.html: config first, then installation paths. */
function resolveDistIndex(config) {
  const candidates = []
  if (typeof config?.distIndex === 'string' && config.distIndex !== '') candidates.push(config.distIndex)
  if (typeof process.resourcesPath === 'string') {
    candidates.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai',
      'dsh-web-frontend', 'dist', 'index.html'))
  }
  try {
    const pkg = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-web-frontend/package.json')
    candidates.push(join(dirname(pkg), 'dist', 'index.html'))
  } catch {
    // The bundle declares no peer dependency on purpose; ignore.
  }
  return candidates.find(candidate => existsSync(candidate))
}

/**
 * Buffer the request body once, so the same bytes can be recorded as evidence
 * and replayed into the fetch Request.
 * @param req - incoming node request.
 * @returns the body bytes, or undefined for GET/HEAD and empty bodies.
 */
async function readBody(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return undefined
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return chunks.length === 0 ? undefined : Buffer.concat(chunks)
}

/** node:http -> fetch bridge, mirroring dsh-client-connection/src/http-bridge.ts (buffered body). */
function toFetchRequest(req, signal, pathOverride, body) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : `${HOST}:${String(PORT)}`
  const url = new URL(pathOverride ?? req.url ?? '/', `http://${host}`)
  const method = req.method ?? 'GET'
  const headers = Object.fromEntries(
    Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
  )
  return new Request(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
    signal,
  })
}

/** Write a fetch Response to a node:http ServerResponse, preserving every Set-Cookie. */
async function writeFetchResponse(res, response, signal) {
  const headers = Object.fromEntries(response.headers.entries())
  const cookies = response.headers.getSetCookie()
  if (cookies.length > 0) headers['set-cookie'] = cookies
  res.writeHead(response.status, headers)
  if (response.body === null) {
    res.end()
    return
  }
  for await (const chunk of response.body) {
    if (signal.aborted) continue
    if (!res.write(chunk) && !res.destroyed) {
      await new Promise((resolve) => {
        const done = () => {
          res.off('drain', done)
          res.off('close', done)
          resolve()
        }
        res.once('drain', done)
        res.once('close', done)
      })
    }
  }
  res.end()
}

/** The action list of one tier, for one resource kind. */
function actionsFor(kind, resourceKind) {
  const tier = state.modes[kind]
  if (tier === 'revoked' || tier === undefined) return []
  const read = resourceKind === 'global' ? READ_GLOBAL : READ_SESSION
  const extra = resourceKind === 'global' ? [] : state.extraSessionActions
  if (tier === 'readonly') return [...read, ...extra]
  const write = resourceKind === 'global' ? WRITE_GLOBAL : WRITE_SESSION
  return [...read, ...write, ...extra]
}

/** Every binding of one principal: one `global` binding plus one per granted Session. */
function bindingsFor(kind) {
  const globalActions = actionsFor(kind, 'global')
  const sessionActions = state.sessionRoleKeepsList
    ? actionsFor(kind, 'session')
    : actionsFor(kind, 'session').filter(action => action !== 'session/list')
  const bindings = []
  if (globalActions.length > 0) {
    bindings.push({
      role: { name: `${kind}-global`, resource: 'global', actions: globalActions },
      resource: { kind: 'global' },
    })
  }
  if (sessionActions.length > 0) {
    for (const id of state.sessionIds) {
      bindings.push({
        role: { name: `${kind}-session`, resource: 'session', actions: sessionActions },
        resource: { kind: 'session', id },
      })
    }
  }
  return bindings
}

/**
 * Register one policy per non-owner kind. The same function serves both tiers:
 * the tier is read from `state.modes` at decision time, so revocation is a state
 * flip plus `invalidate()` rather than a policy re-registration (which the
 * service refuses for a kind that already has one).
 */
function registerPolicies(ctx, remoteAccess) {
  for (const kind of ['device-ro', 'device-rw']) {
    remoteAccess.registerPolicy(kind, {
      bindings: (principal) => {
        const bindings = bindingsFor(kind)
        log('policy bindings()', kind, JSON.stringify(principal), '->', bindings.length, 'bindings')
        return bindings
      },
      explain: (request) => `s3-spike: ${kind} (${state.modes[kind]}) may not call ${request.action}`,
    })
    log('policy registered', kind, 'tier', state.modes[kind])
  }
}

/** All peers of one principal kind, for `invalidate(principal)`. */
function peersOfKind(kind) {
  return Object.values(state.peers).filter(peer => peer.principal.kind === kind)
}

/** Run one control op; returns a JSON-serializable answer. */
function control(op, remoteAccess) {
  const at = Date.now()
  switch (op.op) {
    case 'peers':
      return {
        at,
        peers: Object.fromEntries(Object.entries(state.peers).map(([key, peer]) => [key, {
          id: peer.id,
          principal: peer.principal,
          interactions: peer.interactions,
        }])),
        modes: { ...state.modes },
        sessionIds: state.sessionIds,
        sessionRoleKeepsList: state.sessionRoleKeepsList,
      }
    case 'snapshot': {
      const peer = state.peers[op.as]
      if (peer === undefined) return { at, error: `unknown peer ${String(op.as)}` }
      return {
        at,
        as: op.as,
        peerId: peer.id,
        principal: peer.principal,
        snapshot: remoteAccess.snapshotFor(peer.principal),
      }
    }
    case 'setMode': {
      if (!(op.kind in state.modes)) return { at, error: `unknown kind ${String(op.kind)}` }
      state.modes[op.kind] = op.mode
      const invalidated = []
      // `invalidate: false` separates "decide() re-reads bindings" from
      // "invalidate() pushes open snapshot followers".
      if (op.invalidate !== false) {
        for (const peer of peersOfKind(op.kind)) {
          remoteAccess.invalidate(peer.principal)
          invalidated.push(peer.id)
        }
      }
      record({ at, control: 'setMode', kind: op.kind, mode: op.mode, invalidated })
      return {
        at,
        kind: op.kind,
        mode: op.mode,
        invalidated,
        snapshot: remoteAccess.snapshotFor(peersOfKind(op.kind)[0]?.principal ?? { kind: op.kind }),
      }
    }
    case 'setSessionRoleKeepsList': {
      state.sessionRoleKeepsList = op.value === true
      for (const peer of Object.values(state.peers)) remoteAccess.invalidate(peer.principal)
      record({ at, control: 'setSessionRoleKeepsList', value: state.sessionRoleKeepsList })
      return { at, sessionRoleKeepsList: state.sessionRoleKeepsList }
    }
    case 'setExtraSessionActions': {
      state.extraSessionActions = Array.isArray(op.actions) ? op.actions : []
      for (const peer of Object.values(state.peers)) remoteAccess.invalidate(peer.principal)
      record({ at, control: 'setExtraSessionActions', actions: state.extraSessionActions })
      return { at, extraSessionActions: state.extraSessionActions }
    }
    case 'grantSession': {
      if (typeof op.sessionId !== 'string' || op.sessionId === '') return { at, error: 'sessionId required' }
      if (!state.sessionIds.includes(op.sessionId)) state.sessionIds.push(op.sessionId)
      for (const peer of peersOfKind('device-ro')) remoteAccess.invalidate(peer.principal)
      for (const peer of peersOfKind('device-rw')) remoteAccess.invalidate(peer.principal)
      record({ at, control: 'grantSession', sessionId: op.sessionId })
      return { at, sessionIds: state.sessionIds }
    }
    default:
      return { at, error: `unknown op ${String(op.op)}` }
  }
}

/** Mount the shared-channel listener with per-Peer routes plus the control plane. */
function startListener(ctx, remoteAccess, readIndexHtml) {
  const shared = ctx.connection.createSharedFetchHandler('/api')

  const server = http.createServer(async (req, res) => {
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableEnded) abort.abort() })
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${String(PORT)}`}`)

    try {
      if (url.pathname === '/_s3/control' && req.method === 'POST') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        let op
        try {
          op = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: 'body is not JSON' }))
          return
        }
        const answer = control(op, remoteAccess)
        log('control', JSON.stringify(op), '->', JSON.stringify(answer).slice(0, 300))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(answer))
        return
      }

      // /as/<peer>/... — run the same request as the named non-owner (or owner) Peer.
      let peerKey = 'ro'
      let pathname = url.pathname
      const match = /^\/as\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(url.pathname)
      if (match !== null) {
        peerKey = match[1]
        pathname = match[2] ?? '/'
      }
      const peer = state.peers[peerKey]
      if (peer === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(`s3: unknown peer route ${JSON.stringify(peerKey)}\n`)
        return
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/' || pathname === '/index.html')) {
        const raw = await readIndexHtml()
        const rendered = ctx.webServer.renderIndex(raw, peer)
        const line = rendered.split('\n').find(text => text.includes('__DSH_REMOTE_ACCESS__')) ?? ''
        log('index render', peerKey, 'bytes', rendered.length, 'snapshotLine', line.slice(0, 240))
        record({ at: Date.now(), kind: 'index', peer: peerKey, bytes: rendered.length, snapshotLine: line })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(req.method === 'HEAD' ? undefined : rendered)
        return
      }

      if (pathname === '/api' || pathname.startsWith('/api/')) {
        const started = Date.now()
        const target = pathname + url.search
        const bodyBuffer = await readBody(req)
        const bodyText = bodyBuffer?.toString('utf8')
        const request = toFetchRequest(req, abort.signal, target, bodyBuffer)
        const response = await shared.fetch(request, peer)
        const responseText = await response.clone().text()
        record({
          at: started,
          kind: 'api',
          peer: peerKey,
          principalKind: peer.principal.kind,
          method: req.method,
          endpoint: pathname.slice('/api/'.length),
          requestBody: bodyText,
          status: response.status,
          contentType: response.headers.get('content-type'),
          responseBody: responseText.slice(0, 4000),
          durationMs: Date.now() - started,
        })
        log('api', peerKey, req.method, pathname, '->', response.status)
        await writeFetchResponse(res, response, abort.signal)
        return
      }

      if (req.method === 'GET' || req.method === 'HEAD') {
        const request = new Request(url, {
          method: req.method,
          headers: Object.fromEntries(
            Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
          ),
          signal: abort.signal,
        })
        const response = await ctx.webServer.readResource(request, peer)
        log('readResource', peerKey, req.method, url.pathname, '->', response.status)
        await writeFetchResponse(res, response, abort.signal)
        return
      }

      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('s3: not found\n')
    } catch (error) {
      log('handler error', url.pathname, error?.stack ?? String(error))
      record({ at: Date.now(), kind: 'error', path: url.pathname, error: String(error?.stack ?? error) })
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`s3 error: ${String(error)}\n`)
    }
  })

  server.on('upgrade', (req, socket) => {
    // The shared Fetch channel has no upgrade entry point (S1 B7): streams need
    // the main listener's /api/remote.mux WebSocket.
    log('upgrade refused', req.url)
    socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    socket.destroy()
  })

  server.listen(PORT, HOST, () => log('listening', `http://${HOST}:${String(PORT)}`))
  return server
}

/**
 * Mount the S3 spike.
 * @param ctx - host context with webServer and connection.
 * @param config - evidencePath and optional distIndex from the bundle patch.
 */
export function apply(ctx, config) {
  state.evidencePath = typeof config?.evidencePath === 'string' ? config.evidencePath : ''
  const remoteAccess = ctx.get('remoteAccess')
  if (remoteAccess === undefined) {
    log('FATAL: ctx.remoteAccess is absent; policies cannot be registered')
    return
  }

  state.peers = {
    ro: ctx.connection.createPeer({
      principal: { kind: 'device-ro', deviceId: 's3-device-ro' },
      interactions: 'none',
    }),
    rw: ctx.connection.createPeer({
      principal: { kind: 'device-rw', deviceId: 's3-device-rw' },
      interactions: 'none',
    }),
    guest: ctx.connection.createPeer({
      principal: { kind: 'device-guest', deviceId: 's3-device-guest' },
      interactions: 'none',
    }),
    // Same read-only policy kind, but allowed to answer: proves whether a
    // non-owner Peer can carry the approval answerer role at all.
    answer: ctx.connection.createPeer({
      principal: { kind: 'device-ro', deviceId: 's3-device-ro-answer' },
      interactions: 'answer',
    }),
    // Host-side setup / comparison Peer: the owner bypasses access checks.
    owner: ctx.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'answer',
    }),
  }
  for (const [key, peer] of Object.entries(state.peers)) {
    log('peer', key, peer.id, JSON.stringify(peer.principal), 'interactions', String(peer.interactions))
  }
  registerPolicies(ctx, remoteAccess)

  const indexHtml = resolveDistIndex(config)
  log('resolved index.html', indexHtml ?? '(missing)')
  const server = startListener(ctx, remoteAccess, async () => {
    if (indexHtml === undefined) throw new Error('s3: index.html was not resolved')
    return readFile(indexHtml, 'utf8')
  })

  ctx.effect(() => () => {
    server.close()
    server.closeAllConnections?.()
    for (const peer of Object.values(state.peers)) void peer.dispose?.()
  }, 's3-spike: shared listener and Peers')

  record({
    at: Date.now(),
    kind: 'boot',
    origin: ctx.webServer.getOrigin(),
    port: PORT,
    indexHtml: indexHtml ?? null,
    peers: Object.fromEntries(Object.entries(state.peers).map(([key, peer]) => [key, {
      id: peer.id, principal: peer.principal, interactions: peer.interactions,
    }])),
  })
  log('ready', JSON.stringify({ origin: ctx.webServer.getOrigin(), port: PORT }))
}
