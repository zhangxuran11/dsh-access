import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  credentialsAvailable,
  deleteHubConfig,
  forgetHubConfig,
  HUB_CONFIG_FILENAME,
  readHubConfig,
  resolveHubConfigPath,
  resolveHubToken,
  storeHubToken,
  writeHubConfig,
} from '../lib/hub-config.js'

/** 临时目录 + 自动清理。 */
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-access-hub-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** 收集警告的 logger。 */
function captureLog() {
  const warnings = []
  return {
    warnings,
    log: {
      warn: (...args) => warnings.push(args.join(' ')),
      info: () => {},
    },
  }
}

/** 只提供 credentials 服务的假 ctx。 */
function fakeContext(credentials) {
  return {
    get(name) {
      return name === 'credentials' ? credentials : undefined
    },
  }
}

test('profileContext 目录优先于环境变量', () => {
  const fromService = resolveHubConfigPath(
    { DSH_PROFILE_DIR: 'E:\\tmp\\env-profile' },
    'E:\\tmp\\service-profile',
  )
  assert.equal(fromService, join('E:\\tmp\\service-profile', HUB_CONFIG_FILENAME))

  const blankService = resolveHubConfigPath({ DSH_PROFILE_DIR: 'E:\\tmp\\env-profile' }, '   ')
  assert.equal(blankService, join('E:\\tmp\\env-profile', HUB_CONFIG_FILENAME))
})

test('路径优先用 DSH_PROFILE_DIR，空值退回 ~/.dsh', () => {
  const fromProfile = resolveHubConfigPath({ DSH_PROFILE_DIR: 'E:\\tmp\\profile' })
  assert.equal(fromProfile, join('E:\\tmp\\profile', HUB_CONFIG_FILENAME))

  const blank = resolveHubConfigPath({ DSH_PROFILE_DIR: '   ' })
  assert.equal(blank, join(homedir(), '.dsh', HUB_CONFIG_FILENAME))

  const fallback = resolveHubConfigPath({})
  assert.equal(fallback, join(homedir(), '.dsh', HUB_CONFIG_FILENAME))
})

test('写入后可读回，目录不存在会自动创建，且默认不含 token', async t => {
  const dir = await tempDir(t)
  const path = join(dir, 'nested', 'deeper', HUB_CONFIG_FILENAME)

  const written = await writeHubConfig({ host: '127.0.0.1', port: 9808, name: '测试主机' }, { path })
  assert.equal(written.host, '127.0.0.1')
  assert.equal(written.port, 9808)
  assert.equal(written.name, '测试主机')
  assert.equal(typeof written.savedAt, 'string')
  assert.ok(!Number.isNaN(Date.parse(written.savedAt)))

  const saved = await readHubConfig({ path })
  assert.deepEqual(
    { host: saved.host, port: saved.port, name: saved.name, savedAt: saved.savedAt },
    { host: '127.0.0.1', port: 9808, name: '测试主机', savedAt: written.savedAt },
  )
  assert.equal(saved.token, undefined)
  assert.equal(saved.tokenInFile, undefined)

  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.deepEqual(Object.keys(raw).sort(), ['host', 'name', 'port', 'savedAt'])
})

test('文件损坏时按未配置处理且不抛错', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  await writeFile(path, '{ 这不是 JSON', 'utf8')
  const { warnings, log } = captureLog()

  assert.equal(await readHubConfig({ path, log }), null)
  assert.ok(warnings.some(line => line.includes('损坏')))
})

test('缺少 host/port 或端口非法时按未配置处理', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)

  const cases = [
    '{}',
    '[]',
    'null',
    JSON.stringify({ host: '127.0.0.1' }),
    JSON.stringify({ host: '', port: 9808 }),
    JSON.stringify({ host: '127.0.0.1', port: '9808' }),
    JSON.stringify({ host: '127.0.0.1', port: 0 }),
    JSON.stringify({ host: '127.0.0.1', port: 70000 }),
  ]
  for (const body of cases) {
    await writeFile(path, body, 'utf8')
    assert.equal(await readHubConfig({ path }), null, body)
  }
})

test('凭证服务降级写文件时带 tokenInFile，并能读回 token', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)

  await writeHubConfig(
    { host: '127.0.0.1', port: 9808, token: 'fallback-token', tokenInFile: true },
    { path },
  )
  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(raw.token, 'fallback-token')
  assert.equal(raw.tokenInFile, true)

  const saved = await readHubConfig({ path })
  assert.equal(saved.token, 'fallback-token')
  assert.equal(saved.tokenInFile, true)

  const { warnings, log } = captureLog()
  const resolved = await resolveHubToken(fakeContext(undefined), saved, { log })
  assert.deepEqual(resolved, { token: 'fallback-token', source: 'file' })
  assert.ok(warnings.some(line => line.includes('降级')))
})

test('没有 tokenInFile 标记的 token 不被承认', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  await writeFile(
    path,
    JSON.stringify({ host: '127.0.0.1', port: 9808, name: 'x', savedAt: new Date().toISOString(), token: 'sneaky' }),
    'utf8',
  )

  const saved = await readHubConfig({ path })
  assert.equal(saved.token, undefined)
  const resolved = await resolveHubToken(fakeContext(undefined), saved)
  assert.equal(resolved, undefined)
})

test('删除配置幂等', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  await writeHubConfig({ host: '127.0.0.1', port: 9808 }, { path })

  assert.deepEqual(await deleteHubConfig({ path }), { removed: true })
  assert.equal(await readHubConfig({ path }), null)
  assert.deepEqual(await deleteHubConfig({ path }), { removed: false })
})

test('storeHubToken 优先写凭证服务，配置里不留 token', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  const calls = []
  let savedToken
  const credentials = {
    async resolve() { return savedToken ? { value: savedToken, source: 'file' } : undefined },
    async set(ref, value) { calls.push(['set', ref, value]); savedToken = value },
    async unset() { calls.push(['unset']) },
  }
  const ctx = fakeContext(credentials)

  const stored = await storeHubToken(ctx, 'secret-token')
  assert.deepEqual(stored, { stored: true, tokenInFile: false, source: 'credentials' })
  assert.deepEqual(calls, [['set', 'DSH_ACCESS_AGENT_TOKEN', 'secret-token']])

  await writeHubConfig({ host: '127.0.0.1', port: 9808, token: 'secret-token', tokenInFile: stored.tokenInFile }, { path })
  const raw = JSON.parse(await readFile(path, 'utf8'))
  assert.equal(raw.token, undefined)
  assert.equal(raw.tokenInFile, undefined)

  const resolved = await resolveHubToken(ctx, await readHubConfig({ path }))
  assert.deepEqual(resolved, { token: 'secret-token', source: 'credentials' })
})

test('凭证服务写入失败时明确降级写文件并告警', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  const credentials = {
    async resolve() { return undefined },
    async set() { throw new Error('credential store is read-only') },
  }
  const { warnings, log } = captureLog()
  const stored = await storeHubToken(fakeContext(credentials), 'fallback-token', { log })

  assert.deepEqual(stored, { stored: true, tokenInFile: true, source: 'file' })
  assert.ok(warnings.some(line => line.includes('写入凭证') && line.includes('明文落盘')))

  await writeHubConfig({ host: '127.0.0.1', port: 9808, token: 'fallback-token', tokenInFile: true }, { path })
  const resolved = await resolveHubToken(fakeContext(undefined), await readHubConfig({ path }), { log })
  assert.deepEqual(resolved, { token: 'fallback-token', source: 'file' })
})

test('没有凭证服务时 storeHubToken 返回文件降级', async () => {
  const { warnings, log } = captureLog()
  const stored = await storeHubToken(fakeContext(undefined), 'token-x', { log })
  assert.equal(stored.tokenInFile, true)
  assert.ok(warnings.some(line => line.includes('凭证服务不可用')))
})

test('空 token 不保存', async () => {
  assert.deepEqual(await storeHubToken(fakeContext(undefined), ''), {
    stored: false,
    tokenInFile: false,
    source: 'none',
  })
})

test('forgetHubConfig 同时删除配置与凭证', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  const calls = []
  const credentials = {
    async resolve() { return undefined },
    async set() {},
    async unset() { calls.push('unset') },
  }
  await writeHubConfig({ host: '127.0.0.1', port: 9808 }, { path })

  const forgotten = await forgetHubConfig(fakeContext(credentials), { path })
  assert.deepEqual(forgotten, { configRemoved: true, tokenCleared: true })
  assert.deepEqual(calls, ['unset'])
  assert.equal(await readHubConfig({ path }), null)
})

test('凭证服务缺失时 forget 也算清掉文件里的降级 token', async t => {
  const dir = await tempDir(t)
  const path = join(dir, HUB_CONFIG_FILENAME)
  await writeHubConfig(
    { host: '127.0.0.1', port: 9808, token: 'fallback-token', tokenInFile: true },
    { path },
  )

  const forgotten = await forgetHubConfig(fakeContext(undefined), { path })
  assert.deepEqual(forgotten, { configRemoved: true, tokenCleared: true })
  assert.equal(await readHubConfig({ path }), null)
})

test('ctx.get 抛错时按凭证服务不可用处理', () => {
  const throwing = { get() { throw new Error('service unavailable') } }
  assert.equal(credentialsAvailable(throwing), false)
})
