import assert from 'node:assert/strict'
import test from 'node:test'

import { OwnerCookieCache, parseOwnerCookie } from '../lib/owner-session.js'

test('parseOwnerCookie：解析第一张 cookie 与 Max-Age', () => {
  const parsed = parseOwnerCookie('dsh-auth-abc=value==; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict')
  assert.deepEqual(parsed, { cookie: 'dsh-auth-abc=value==', maxAgeSeconds: 2592000 })
})

test('parseOwnerCookie：没有 Max-Age 时用兜底有效期，非法输入返回 undefined', () => {
  const parsed = parseOwnerCookie('dsh-auth-abc=value; Path=/')
  assert.equal(parsed.cookie, 'dsh-auth-abc=value')
  assert.ok(parsed.maxAgeSeconds > 0)
  assert.equal(parseOwnerCookie(''), undefined)
  assert.equal(parseOwnerCookie('novalue'), undefined)
})

test('OwnerCookieCache：并发请求只交换一次', async () => {
  let minted = 0
  const cache = new OwnerCookieCache(async () => {
    minted += 1
    return { cookie: 'owner=1', maxAgeSeconds: 3600 }
  })
  const cookies = await Promise.all([
    cache.get('http://127.0.0.1:3080'),
    cache.get('http://127.0.0.1:3080'),
    cache.get('http://127.0.0.1:3080'),
  ])
  assert.deepEqual(cookies, ['owner=1', 'owner=1', 'owner=1'])
  assert.equal(minted, 1)
})

test('OwnerCookieCache：有效期内复用，到期后重新交换', async () => {
  let now = 1_000_000
  let minted = 0
  const cache = new OwnerCookieCache(async () => {
    minted += 1
    return { cookie: `owner=${minted}`, maxAgeSeconds: 100 }
  }, { now: () => now })

  assert.equal(await cache.get('http://127.0.0.1:3080'), 'owner=1')
  now += 89_999
  assert.equal(await cache.get('http://127.0.0.1:3080'), 'owner=1')
  assert.equal(minted, 1)
  // 100s 有效期、提前 10s 刷新：90s 整点应重新交换。
  now += 1
  assert.equal(await cache.get('http://127.0.0.1:3080'), 'owner=2')
  assert.equal(minted, 2)
})

test('OwnerCookieCache：invalidate 后下一次重新交换', async () => {
  let minted = 0
  const cache = new OwnerCookieCache(async () => {
    minted += 1
    return `owner=${minted}`
  })
  const origin = 'http://127.0.0.1:3080'
  assert.equal(await cache.get(origin), 'owner=1')
  cache.invalidate(origin)
  assert.equal(await cache.get(origin), 'owner=2')
  assert.equal(minted, 2)
})

test('OwnerCookieCache：不同 origin 各自缓存', async () => {
  const minted = []
  const cache = new OwnerCookieCache(async origin => {
    minted.push(origin)
    return { cookie: `owner:${origin}`, maxAgeSeconds: 3600 }
  })
  assert.equal(await cache.get('http://127.0.0.1:3080'), 'owner:http://127.0.0.1:3080')
  assert.equal(await cache.get('http://127.0.0.1:3081'), 'owner:http://127.0.0.1:3081')
  assert.deepEqual(minted, ['http://127.0.0.1:3080', 'http://127.0.0.1:3081'])
})

test('OwnerCookieCache：交换失败不缓存，下一次会重试', async () => {
  let calls = 0
  const cache = new OwnerCookieCache(async () => {
    calls += 1
    if (calls === 1) throw new Error('temporarily unavailable')
    return { cookie: 'owner=ok', maxAgeSeconds: 3600 }
  })
  await assert.rejects(cache.get('http://127.0.0.1:3080'), /temporarily unavailable/)
  assert.equal(await cache.get('http://127.0.0.1:3080'), 'owner=ok')
  assert.equal(calls, 2)
})
