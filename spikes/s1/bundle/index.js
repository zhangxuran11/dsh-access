/**
 * S1 spike bundle — two candidate listeners beside the main `dsh web` listener.
 *
 *  A. 127.0.0.1:57410 — reverse proxy to `ctx.webServer.getOrigin()` (HTTP +
 *     WebSocket upgrade).
 *  B. 127.0.0.1:57411 — shared channel: `ctx.connection.createSharedFetchHandler('/api')`
 *     called with a non-owner Peer, and `ctx.webServer.renderIndex(html, peer)` for `/`.
 *
 * Evidence is written to `statePath` (JSON) and logged with the `[s1]` prefix.
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const name = 's1-spike'
export const inject = ['webServer', 'connection']

const HOST = '127.0.0.1'
const A_PORT = 57410
const B_PORT = 57411

/** Uniform log prefix so the boot job output is greppable. */
function log(...args) {
  console.log('[s1]', ...args)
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

/** node:http -> fetch bridge, mirroring dsh-client-connection/src/http-bridge.ts (buffered body). */
async function toFetchRequest(req, signal, pathOverride) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : `${HOST}:${String(B_PORT)}`
  const url = new URL(pathOverride ?? req.url ?? '/', `http://${host}`)
  const method = req.method ?? 'GET'
  const headers = Object.fromEntries(
    Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
  )
  let body
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    if (chunks.length > 0) body = Buffer.concat(chunks)
  }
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

/** Raw status line + headers for a hand-written upgrade answer. */
function rawHead(statusCode, statusMessage, rawHeaders) {
  const lines = [`HTTP/1.1 ${String(statusCode)} ${statusMessage ?? ''}`]
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    lines.push(`${rawHeaders[i]}: ${rawHeaders[i + 1]}`)
  }
  return `${lines.join('\r\n')}\r\n\r\n`
}

/** Path A: transparent HTTP + upgrade reverse proxy to the main listener. */
function startReverseProxy(ctx) {
  const upstreamOf = () => {
    const url = new URL(ctx.webServer.getOrigin())
    return {
      hostname: url.hostname,
      port: Number(url.port),
    }
  }

  const server = http.createServer((req, res) => {
    const upstream = http.request({
      ...upstreamOf(),
      method: req.method,
      path: req.url,
      // Preserve the browser-facing Host: the Connection trust fence compares it.
      headers: req.headers,
    }, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers)
      upRes.pipe(res)
    })
    upstream.on('error', (error) => {
      log('A http error', req.method, req.url, error.message)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`proxy upstream error: ${error.message}`)
    })
    req.pipe(upstream)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = http.request({
      ...upstreamOf(),
      method: 'GET',
      path: req.url,
      headers: req.headers,
    })

    upstream.on('upgrade', (upRes, upSocket, upHead) => {
      log('A upgrade established', req.url, upRes.statusCode)
      clientSocket.write(rawHead(upRes.statusCode ?? 101, upRes.statusMessage, upRes.rawHeaders))
      if (upHead.length > 0) clientSocket.write(upHead)
      if (head.length > 0) upSocket.write(head)
      upSocket.pipe(clientSocket)
      clientSocket.pipe(upSocket)
      upSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => upSocket.destroy())
    })

    upstream.on('response', (upRes) => {
      log('A upgrade refused by upstream', req.url, upRes.statusCode)
      clientSocket.write(rawHead(upRes.statusCode, upRes.statusMessage, upRes.rawHeaders))
      upRes.pipe(clientSocket)
      upRes.on('end', () => clientSocket.end())
    })

    upstream.on('error', (error) => {
      log('A upgrade error', req.url, error.message)
      clientSocket.destroy()
    })

    upstream.end()
  })

  server.listen(A_PORT, HOST, () => log('A listening', `http://${HOST}:${String(A_PORT)}`))
  return server
}

/** Path B: shared-channel listener driven by a non-owner Peer. */
function startSharedChannel(ctx, readIndexHtml) {
  const peer = ctx.connection.createPeer({
    principal: { kind: 'device', deviceId: 'remote-device-1' },
    interactions: 'none',
  })
  log('B peer', peer.id, JSON.stringify(peer.principal), 'interactions', peer.interactions)
  // A second non-owner Peer whose principal kind has no policy: the baseline
  // that shows what the shared channel does without `registerPolicy`.
  const guestPeer = ctx.connection.createPeer({
    principal: { kind: 'device-guest', deviceId: 'remote-device-guest' },
    interactions: 'none',
  })
  log('B guest peer', guestPeer.id, JSON.stringify(guestPeer.principal))

  const shared = ctx.connection.createSharedFetchHandler('/api')

  const server = http.createServer(async (req, res) => {
    const abort = new AbortController()
    res.on('close', () => { if (!res.writableEnded) abort.abort() })
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${String(B_PORT)}`}`)

    try {
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (url.pathname === '/' || url.pathname === '/index.html') {
          const raw = await readIndexHtml()
          const rendered = ctx.webServer.renderIndex(raw, peer)
          log('B index', url.pathname, 'raw', raw.length, 'rendered', rendered.length,
            'remoteAccess', rendered.includes('__DSH_REMOTE_ACCESS__'))
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(req.method === 'HEAD' ? undefined : rendered)
          return
        }
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const request = await toFetchRequest(req, abort.signal)
        const response = await shared.fetch(request, peer)
        log('B /api', req.method, url.pathname, '->', response.status)
        await writeFetchResponse(res, response, abort.signal)
        return
      }
      if (url.pathname.startsWith('/s1/no-policy/api/')) {
        // Same bridge, but the Peer's principal kind has no registered policy.
        const stripped = url.pathname.slice('/s1/no-policy'.length)
        const request = await toFetchRequest(req, abort.signal, stripped + url.search)
        const response = await shared.fetch(request, guestPeer)
        log('B /api(no-policy)', req.method, stripped, '->', response.status)
        await writeFetchResponse(res, response, abort.signal)
        return
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        // Static dist assets come from the in-process resource read: the
        // webserver fallback owner serves them without an HTTP exchange.
        const request = new Request(url, {
          method: req.method,
          headers: Object.fromEntries(
            Object.entries(req.headers).filter(([, value]) => typeof value === 'string'),
          ),
          signal: abort.signal,
        })
        const response = await ctx.webServer.readResource(request, peer)
        log('B readResource', req.method, url.pathname, '->', response.status)
        await writeFetchResponse(res, response, abort.signal)
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('s1 path-b: not found\n')
    } catch (error) {
      log('B handler error', url.pathname, error?.stack ?? String(error))
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`s1 path-b error: ${String(error)}\n`)
    }
  })

  server.on('upgrade', (req, socket) => {
    // The shared Fetch channel has no upgrade entry point: the only /api
    // WebSocket route is registered on the main listener by api-gateway.
    log('B upgrade refused', req.url)
    socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    socket.destroy()
  })

  server.listen(B_PORT, HOST, () => log('B listening', `http://${HOST}:${String(B_PORT)}`))
  return server
}

/**
 * Register the non-owner policy for the spike's device principal kind.
 *
 * Without a policy every non-owner call is refused with `no-allow`; this
 * returns the `global` actions the bundle patch granted, which is what a
 * future connector would have to do for its own principal kind.
 * @param ctx - host context carrying `remoteAccess`.
 * @param config - optional `deviceGlobalActions` string array.
 */
function registerDevicePolicy(ctx, config) {
  const actions = config?.deviceGlobalActions
  if (!Array.isArray(actions) || actions.length === 0) {
    log('B policy skipped (no deviceGlobalActions configured)')
    return
  }
  const remoteAccess = ctx.get('remoteAccess')
  if (remoteAccess === undefined) {
    log('B policy skipped (ctx.remoteAccess is absent)')
    return
  }
  remoteAccess.registerPolicy('device', {
    bindings: (principal) => {
      log('B policy bindings()', JSON.stringify(principal))
      return [{
        role: { name: 's1-spike-device', resource: 'global', actions },
        resource: { kind: 'global' },
      }]
    },
    explain: (request) => `s1-spike: device may not call ${request.action}`,
  })
  log('B policy registered', 'kind=device', 'actions', actions.join(','))
}

/**
 * Mount both spike listeners and record the evidence handle.
 * @param ctx - host context with webServer and connection.
 * @param config - statePath and optional distIndex from the bundle patch.
 */
export function apply(ctx, config) {
  const indexHtml = resolveDistIndex(config)
  log('resolved index.html', indexHtml ?? '(missing)')
  registerDevicePolicy(ctx, config)

  const servers = []
  servers.push(startReverseProxy(ctx))
  servers.push(startSharedChannel(ctx, async () => {
    if (indexHtml === undefined) throw new Error('s1: index.html was not resolved')
    return readFile(indexHtml, 'utf8')
  }))

  ctx.effect(() => () => {
    for (const server of servers) {
      server.close()
      server.closeAllConnections?.()
    }
  }, 's1-spike: second listeners')

  const state = {
    origin: ctx.webServer.getOrigin(),
    port: ctx.webServer.port,
    aPort: A_PORT,
    bPort: B_PORT,
    indexHtml: indexHtml ?? null,
    // The launch token exchange must be performed through the proxy authority
    // so the minted cookie is bound to 127.0.0.1:57410.
    tokenUrlA: ctx.connection.authenticatedUrl(`http://${HOST}:${String(A_PORT)}/`),
    note: 'tokenUrlA is a process credential for this spike only',
  }
  if (typeof config?.statePath === 'string' && config.statePath !== '') {
    writeFile(config.statePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      .then(() => log('state written', config.statePath))
      .catch(error => log('state write failed', String(error)))
  }
  log('ready', JSON.stringify({ origin: state.origin, a: state.aPort, b: state.bPort }))
}
