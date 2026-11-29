import test from 'node:test'
import assert from 'node:assert/strict'

import { createApprovalBridge, DEFAULT_APPROVAL_TIMEOUT_MS } from '../lib/approval-bridge.js'

/** 造一个够用的 ApprovalRequestEvent（dsh 的答案方只依赖这些字段）。 */
function makeRequest(overrides = {}) {
  return {
    agent: { session: { id: 'session-a' } },
    toolName: 'pwsh',
    reason: '写工作区外的文件',
    callId: 'call-1',
    ...overrides,
  }
}

/** 测试里不把桥日志打到 stderr，避免干扰 TAP。 */
const silentLog = { info() {}, warn() {}, error() {} }

function createBridge(options = {}) {
  return createApprovalBridge({ log: silentLog, ...options })
}

/** 登记一个请求并返回它的 id；handle 在返回 Promise 前已同步建好 entry。 */
function start(bridge, overrides) {
  const pending = bridge.handle(makeRequest(overrides))
  const entry = bridge.list()[0]
  assert.ok(entry, '请求应该出现在待决列表里')
  return { pending, entry }
}

test('默认超时仍是 120s', async () => {
  assert.equal(DEFAULT_APPROVAL_TIMEOUT_MS, 120_000)
  const bridge = createBridge()
  const { pending, entry } = start(bridge)
  assert.equal(entry.expiresAt - entry.createdAt, 120_000)
  bridge.dispose()
  assert.equal(await pending, 'unavailable')
})

test('allow 返回 allowed-once，并从待决列表移除', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const { pending, entry } = start(bridge)
  assert.equal(entry.tool, 'pwsh')
  assert.equal(entry.sessionId, 'session-a')
  assert.equal(entry.reason, '写工作区外的文件')
  assert.equal(entry.params.callId, 'call-1')
  assert.equal(entry.expiresAt - entry.createdAt, 5_000)

  const result = bridge.httpDecide({ id: entry.id, decision: 'allow' })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ok: true })
  assert.equal(await pending, 'allowed-once')
  assert.equal(bridge.list().length, 0)
})

test('deny 返回 rejected', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const { pending, entry } = start(bridge)
  assert.equal(bridge.httpDecide({ id: entry.id, decision: 'deny' }).status, 200)
  assert.equal(await pending, 'rejected')
})

test('未知 id 返回 404', t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const result = bridge.httpDecide({ id: 'does-not-exist', decision: 'allow' })
  assert.equal(result.status, 404)
  assert.equal(result.body.ok, false)
})

test('同一请求重复 decide 返回 409，且第一次决定生效', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const { pending, entry } = start(bridge)
  assert.equal(bridge.httpDecide({ id: entry.id, decision: 'allow' }).status, 200)

  const second = bridge.httpDecide({ id: entry.id, decision: 'deny' })
  assert.equal(second.status, 409)
  assert.equal(second.body.ok, false)
  assert.equal(second.body.outcome, 'allowed-once')

  assert.equal(await pending, 'allowed-once')
})

test('超时返回 unavailable（fail closed），之后 decide 是 409', async t => {
  const bridge = createBridge({ timeoutMs: 30 })
  t.after(() => bridge.dispose())

  const startedAt = Date.now()
  const { pending, entry } = start(bridge)
  assert.equal(await pending, 'unavailable')
  assert.ok(Date.now() - startedAt >= 20, '至少要等满配置的超时时间')
  assert.equal(bridge.list().length, 0)

  const late = bridge.httpDecide({ id: entry.id, decision: 'allow' })
  assert.equal(late.status, 409)
  assert.equal(late.body.outcome, 'unavailable')
})

test('abort signal 取消请求，返回 cancelled', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const controller = new AbortController()
  const { pending, entry } = start(bridge, { signal: controller.signal })
  controller.abort()

  assert.equal(await pending, 'cancelled')
  assert.equal(bridge.httpDecide({ id: entry.id, decision: 'allow' }).status, 409)
})

test('插件停用把待决请求按 unavailable 关闭', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const first = start(bridge)
  const second = start(bridge)
  assert.equal(bridge.pendingCount(), 2)

  bridge.dispose()
  assert.equal(await first.pending, 'unavailable')
  assert.equal(await second.pending, 'unavailable')
  assert.equal(bridge.pendingCount(), 0)
  assert.equal(bridge.list().length, 0)
})

test('并发请求互不影响：只结算被 decide 的那一条', async t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  const first = start(bridge, { callId: 'c1' }).pending
  const second = start(bridge, { callId: 'c2' }).pending
  const third = start(bridge, { callId: 'c3' }).pending
  const ids = bridge.list().map(entry => entry.id)
  assert.equal(ids.length, 3)

  assert.equal(bridge.httpDecide({ id: ids[1], decision: 'deny' }).status, 200)
  assert.equal(bridge.httpDecide({ id: ids[2], decision: 'allow' }).status, 200)
  assert.equal(await second, 'rejected')
  assert.equal(await third, 'allowed-once')

  assert.equal(bridge.list().length, 1)
  assert.equal(bridge.list()[0].id, ids[0])

  assert.equal(bridge.httpDecide({ id: ids[0], decision: 'allow' }).status, 200)
  assert.equal(await first, 'allowed-once')
})

test('请求体缺 id / decision 非法返回 400', t => {
  const bridge = createBridge({ timeoutMs: 5_000 })
  t.after(() => bridge.dispose())

  assert.equal(bridge.httpDecide({ decision: 'allow' }).status, 400)
  assert.equal(bridge.httpDecide({ id: 'x', decision: 'maybe' }).status, 400)
  assert.equal(bridge.httpDecide(null).status, 400)
})

test('日志只出现 id 与 tool，不出现 reason / callId', async t => {
  const messages = []
  const log = {
    info: message => messages.push(String(message)),
    warn: message => messages.push(String(message)),
  }
  const bridge = createApprovalBridge({ timeoutMs: 5_000, log })
  t.after(() => bridge.dispose())

  const { pending, entry } = start(bridge, {
    reason: 'secret-command --token abc',
    callId: 'call-secret',
  })
  assert.ok(messages.some(message => message.includes(entry.id) && message.includes('pwsh')))
  assert.ok(messages.every(message => !message.includes('secret-command')))
  assert.ok(messages.every(message => !message.includes('call-secret')))

  assert.equal(bridge.httpDecide({ id: entry.id, decision: 'allow' }).status, 200)
  assert.equal(await pending, 'allowed-once')
  assert.ok(messages.every(message => !message.includes('secret-command')))
  assert.ok(messages.every(message => !message.includes('call-secret')))
})

/** 等一小段时间，让委托定时器有机会触发。 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('没有手机轮询时，把请求委托给 Web UI', async t => {
  const bridge = createBridge({ timeoutMs: 5_000, delegateDelayMs: 20, presenceWindowMs: 5_000 })
  t.after(() => bridge.dispose())

  let called = 0
  const next = async () => { called += 1; return 'rejected' }
  const pending = bridge.handle(makeRequest(), next)

  assert.equal(await pending, 'rejected')
  assert.equal(called, 1)
  assert.equal(bridge.list().length, 0, '委托后不应再出现在手机列表里')
})

test('手机在轮询时不委托，仍由本桥独占', async t => {
  const bridge = createBridge({ timeoutMs: 5_000, delegateDelayMs: 20, presenceWindowMs: 5_000 })
  t.after(() => bridge.dispose())

  bridge.notePoll()
  let called = 0
  const next = async () => { called += 1; return 'rejected' }
  const pending = bridge.handle(makeRequest(), next)
  const entry = bridge.list()[0]

  await sleep(60)
  assert.equal(called, 0, '有手机轮询时不应调 next')
  assert.equal(bridge.list().length, 1, '请求应仍在待决列表')

  assert.equal(bridge.httpDecide({ id: entry.id, decision: 'allow' }).status, 200)
  assert.equal(await pending, 'allowed-once')
})

test('已委托给 Web UI 后再 decide 返回 409 delegated', async t => {
  const bridge = createBridge({ timeoutMs: 5_000, delegateDelayMs: 10, presenceWindowMs: 5_000 })
  t.after(() => bridge.dispose())

  // next 永不 resolve：模拟 Web UI 正在等待用户点击。
  const pending = bridge.handle(makeRequest(), () => new Promise(() => {}))
  const entry = bridge.list()[0]
  await sleep(40)

  const result = bridge.httpDecide({ id: entry.id, decision: 'allow' })
  assert.equal(result.status, 409)
  assert.equal(result.body.outcome, 'delegated')

  bridge.dispose()
  assert.equal(await pending, 'unavailable')
})
