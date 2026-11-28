/**
 * S1 WebSocket probe: exchange the launch token for a browser cookie through
 * one listener, then attempt a raw WebSocket upgrade on the given port.
 *
 * Usage: node ws-test.mjs <port> <path>
 */
import http from 'node:http'
import net from 'node:net'
import { readFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'

const HERE = new URL('.', import.meta.url)
const state = JSON.parse(await readFile(new URL('runtime.json', HERE), 'utf8'))
const port = Number(process.argv[2] ?? 57410)
const path = process.argv[3] ?? '/api/remote.mux'
const hostHeader = process.argv[4] ?? `127.0.0.1:${String(port)}`
const tokenUrl = new URL(state.tokenUrlA)
tokenUrl.host = `127.0.0.1:${String(port)}`

/** GET the token URL through `listenerPort` and return the minted Set-Cookie. */
function mintCookie(listenerPort) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: listenerPort,
      method: 'GET',
      path: `${tokenUrl.pathname}${tokenUrl.search}`,
      headers: { host: hostHeader },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode, cookie: res.headers['set-cookie']?.[0] ?? '' }))
    })
    req.on('error', reject)
    req.end()
  })
}

/** Send one raw upgrade and report the response head. */
function upgrade(listenerPort, requestPath, cookie) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: listenerPort })
    let buffer = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(8000, () => finish({ error: 'timeout', head: buffer.slice(0, 400) }))
    socket.on('connect', () => {
      const key = randomBytes(16).toString('base64')
      socket.write([
        `GET ${requestPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        ...(cookie === '' ? [] : [`Cookie: ${cookie.split(';', 1)[0]}`]),
        '',
        '',
      ].join('\r\n'))
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('\r\n\r\n')) finish({ head: buffer.slice(0, 1200) })
    })
    socket.on('error', (error) => finish({ error: error.message }))
    socket.on('close', () => finish({ head: buffer.slice(0, 1200) }))
  })
}

const minted = await mintCookie(port)
const result = await upgrade(port, path, minted.cookie)
const statusLine = result.head.split('\r\n', 1)[0]
console.log(JSON.stringify({
  port,
  path,
  tokenExchangeStatus: minted.status,
  cookieMinted: minted.cookie !== '',
  statusLine,
  head: result.head,
  error: result.error ?? null,
}, null, 2))
