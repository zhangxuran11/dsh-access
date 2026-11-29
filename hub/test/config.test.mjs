import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { readConfig } from '../index.js'

let dir
let certPath
let keyPath

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-access-hub-config-'))
  certPath = join(dir, 'cert.pem')
  keyPath = join(dir, 'key.pem')
  await writeFile(certPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n', 'utf8')
  await writeFile(keyPath, '-----BEGIN PRIVATE KEY-----\nMIIB\n-----END PRIVATE KEY-----\n', 'utf8')
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

test('默认：http 8787 + TCP 隧道 8788，未启用 TLS', () => {
  const config = readConfig({})
  assert.equal(config.tunnelPort, 8788)
  assert.equal(config.tls, null)
  assert.equal(config.httpPort, 8787)
})

test('HUB_TUNNEL_PORT=0 明确关闭 TCP；非 0 显式监听', () => {
  assert.equal(readConfig({ HUB_TUNNEL_PORT: '0' }).tunnelPort, null)
  assert.equal(readConfig({ HUB_TUNNEL_PORT: '9001' }).tunnelPort, 9001)
  assert.throws(() => readConfig({ HUB_TUNNEL_PORT: 'oops' }), /HUB_TUNNEL_PORT/)
})

test('启用 TLS 时未设置 HUB_TUNNEL_PORT 默认不监听 TCP', () => {
  const config = readConfig({ HUB_TLS_CERT: certPath, HUB_TLS_KEY: keyPath })
  assert.equal(config.tunnelPort, null)
  assert.match(config.tls.cert, /BEGIN CERTIFICATE/)
  assert.match(config.tls.key, /BEGIN PRIVATE KEY/)

  // 显式端口仍然可以为了本地测试打开。
  const explicit = readConfig({ HUB_TLS_CERT: certPath, HUB_TLS_KEY: keyPath, HUB_TUNNEL_PORT: '9001' })
  assert.equal(explicit.tunnelPort, 9001)
})

test('只配置 TLS 证书或私钥之一时启动前就报错', () => {
  assert.throws(() => readConfig({ HUB_TLS_CERT: certPath }), /必须同时配置/)
  assert.throws(() => readConfig({ HUB_TLS_KEY: keyPath }), /必须同时配置/)
  assert.throws(
    () => readConfig({ HUB_TLS_CERT: join(dir, 'missing.pem'), HUB_TLS_KEY: keyPath }),
    /读取 TLS/,
  )
})
