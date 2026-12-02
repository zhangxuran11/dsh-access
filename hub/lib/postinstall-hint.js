#!/usr/bin/env node
/**
 * 全局安装后的提示：默认只打印用法，不写任何系统文件。
 *
 * 用户级服务不需要 root；设置 DSH_ACCESS_HUB_AUTO_SERVICE=1 可在安装时
 * 直接调用 `install-service`（默认用户级，端口取 HUB_HTTP_PORT 或 8787）。
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

if (process.env.DSH_ACCESS_HUB_NO_HINT === '1') process.exit(0)
const globalInstall = process.env.npm_config_global === 'true' ||
  process.env.npm_config_location === 'global'
if (!globalInstall) process.exit(0)

if (process.env.DSH_ACCESS_HUB_AUTO_SERVICE === '1') {
  const entry = fileURLToPath(new URL('../index.js', import.meta.url))
  const args = [entry, 'install-service']
  if (process.env.HUB_HTTP_PORT) args.push('--port', process.env.HUB_HTTP_PORT)
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.status !== 0) {
    console.error('[dsh-access-hub] 自动安装服务失败；可稍后手动运行：dsh-access-hub install-service')
  }
  process.exit(0)
}

process.stdout.write(`
[dsh-access-hub] 安装完成。常用操作：

  手动运行        dsh-access-hub --port 8787 --password <初始密码>
  查看全部配置    dsh-access-hub --help

  HTTPS           dsh-access-hub --https --port 443 \\
                    --tls-cert <fullchain.pem> --tls-key <privkey.pem>
  HTTP            dsh-access-hub --http --port 8787
                  规则：不给证书=HTTP；--tls-cert + --tls-key=HTTPS

  开机自启        dsh-access-hub install-service
                  默认用户级（~/.config/systemd/user，无需 sudo，端口 8080/8787）
                  443 等特权端口： sudo dsh-access-hub install-service --system
  卸载            dsh-access-hub uninstall-service [--purge]
  只看 unit       dsh-access-hub print-unit

  安装时自动装服务  DSH_ACCESS_HUB_AUTO_SERVICE=1 npm i -g ...
`)
