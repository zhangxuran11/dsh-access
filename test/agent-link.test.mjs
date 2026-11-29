import assert from 'node:assert/strict'
import test from 'node:test'

import { buildAgentUrl, resolveSecure } from '../lib/agent-link.js'

test('resolveSecure：显式 secure 优先于端口与 scheme', () => {
  assert.equal(resolveSecure({ host: 'hub.example.com', port: 443, secure: false }), false)
  assert.equal(resolveSecure({ host: 'hub.example.com', port: 8787, secure: true }), true)
  assert.equal(resolveSecure({ host: 'hub.example.com', port: 8787 }), false)
  assert.equal(resolveSecure({ host: 'hub.example.com', port: 443 }), true)
})

test('resolveSecure：host 带 scheme 时按 scheme 推断', () => {
  assert.equal(resolveSecure({ host: 'wss://hub.example.com', port: 8787 }), true)
  assert.equal(resolveSecure({ host: 'https://hub.example.com', port: 8787 }), true)
  assert.equal(resolveSecure({ host: 'ws://hub.example.com', port: 443 }), false)
  assert.equal(resolveSecure({ host: 'http://hub.example.com', port: 443 }), false)
})

test('buildAgentUrl：明文 hub 推导出 ws://<host>:<port>/agent', () => {
  const url = buildAgentUrl({ host: '127.0.0.1', port: 8787 })
  assert.equal(url.protocol, 'ws:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '8787')
  assert.equal(url.pathname, '/agent')
  assert.equal(url.href, 'ws://127.0.0.1:8787/agent')
})

test('buildAgentUrl：443 或显式 secure 推导出 wss', () => {
  const byPort = buildAgentUrl({ host: 'hub.example.com', port: 443 })
  assert.equal(byPort.protocol, 'wss:')
  assert.equal(byPort.pathname, '/agent')
  // wss 默认端口 443 会被 URL 规范化掉，但连接仍是 443。
  assert.equal(byPort.href, 'wss://hub.example.com/agent')

  const explicitWs = buildAgentUrl({ host: 'hub.example.com', port: 443, secure: false })
  assert.equal(explicitWs.protocol, 'ws:')
  assert.equal(explicitWs.port, '443')

  const explicitWss = buildAgentUrl({ host: 'hub.example.com', port: 8787, secure: true })
  assert.equal(explicitWss.protocol, 'wss:')
  assert.equal(explicitWss.port, '8787')
})

test('buildAgentUrl：host 带 scheme/端口/路径时只取主机名，端口以参数为准', () => {
  const withScheme = buildAgentUrl({ host: 'https://hub.example.com/base', port: 8443 })
  assert.equal(withScheme.protocol, 'wss:')
  assert.equal(withScheme.hostname, 'hub.example.com')
  assert.equal(withScheme.port, '8443')
  assert.equal(withScheme.pathname, '/agent')

  const withPort = buildAgentUrl({ host: 'hub.example.com:9000', port: 8443 })
  assert.equal(withPort.hostname, 'hub.example.com')
  assert.equal(withPort.port, '8443')
})

test('buildAgentUrl：IPv6 字面量加方括号', () => {
  const url = buildAgentUrl({ host: '::1', port: 8787 })
  assert.equal(url.protocol, 'ws:')
  assert.equal(url.hostname, '[::1]')
  assert.equal(url.port, '8787')

  const bracketed = buildAgentUrl({ host: '[::1]', port: 8787 })
  assert.equal(bracketed.hostname, '[::1]')
})

test('buildAgentUrl：host/端口非法时抛错', () => {
  assert.throws(() => buildAgentUrl({ host: '', port: 8787 }), /缺少 hub host/)
  assert.throws(() => buildAgentUrl({ host: '127.0.0.1', port: 0 }), /端口非法/)
  assert.throws(() => buildAgentUrl({ host: '127.0.0.1', port: 70000 }), /端口非法/)
  assert.throws(() => buildAgentUrl({ host: '127.0.0.1', port: 'abc' }), /端口非法/)
})
