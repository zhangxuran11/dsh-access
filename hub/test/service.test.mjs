/** systemd unit 渲染：ExecStart 用命令名，用户/组正确，特权端口能力按需授予。 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { renderUnit } from '../lib/service.js'

const base = {
  command: '/usr/local/bin/dsh-access-hub',
  user: 'dsh-access',
  group: 'dsh-access',
  envFile: '/etc/dsh-access-hub/hub.env',
  dataDir: '/var/lib/dsh-access-hub',
  port: 8787,
}

test('ExecStart 使用 dsh-access-hub 命令，而不是 node 路径', () => {
  const unit = renderUnit(base)
  assert.match(unit, /^ExecStart=\/usr\/local\/bin\/dsh-access-hub$/m)
  assert.doesNotMatch(unit, /^ExecStart=.*node/m)
  assert.match(unit, /^User=dsh-access$/m)
  assert.match(unit, /^Group=dsh-access$/m)
})

test('不生成 ProtectHome：避免把 home 下的数据目录盖成空 tmpfs', () => {
  assert.doesNotMatch(renderUnit(base), /^ProtectHome=/m)
  assert.doesNotMatch(
    renderUnit({ ...base, dataDir: '/home/ubuntu/.dsh-access-hub' }),
    /^ProtectHome=/m,
  )
})

test('小于 1024 的端口授予绑定特权端口能力', () => {
  assert.match(renderUnit({ ...base, port: 443 }), /AmbientCapabilities=CAP_NET_BIND_SERVICE/)
  assert.doesNotMatch(renderUnit({ ...base, port: 8787 }), /AmbientCapabilities/)
})
