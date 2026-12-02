/**
 * 入口识别：npm 在 POSIX 上把 bin 装成符号链接，CLI 必须按 realpath 判断
 * “是不是直接运行”，否则会静默退出且不打印任何内容。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { isEntryPoint } from '../index.js'

const ENTRY = fileURLToPath(new URL('../index.js', import.meta.url))

test('isEntryPoint：真实路径是入口，其他路径不是', () => {
  assert.equal(isEntryPoint(ENTRY, new URL('../index.js', import.meta.url).href), true)
  assert.equal(isEntryPoint(join(tmpdir(), 'not-the-entry.js'), new URL('../index.js', import.meta.url).href), false)
  assert.equal(isEntryPoint(undefined, new URL('../index.js', import.meta.url).href), false)
})

test('通过符号链接运行 CLI 仍能输出版本', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const link = join(dir, 'dsh-access-hub')
  await symlink(ENTRY, link)

  const result = spawnSync(process.execPath, [link, '--version'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/)
})
