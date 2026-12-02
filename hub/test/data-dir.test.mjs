/** 数据目录守卫：不可写必须报错，不能带着内存盘静默启动。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { prepareDataDir } from '../index.js'

test('可写目录通过并留下探测文件清理干净', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-data-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const nested = join(dir, 'nested')
  assert.equal(prepareDataDir(nested), nested)
})

test('把文件当目录时明确报错', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-hub-data-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'not-a-dir')
  await writeFile(file, 'x')
  assert.throws(() => prepareDataDir(file), /数据目录 .* 不可写/)
})
