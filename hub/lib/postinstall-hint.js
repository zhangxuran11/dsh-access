#!/usr/bin/env node
/**
 * 全局安装后的提示：只打印用法，不写任何系统文件。
 *
 * 不在这里自动装 systemd 服务：npm 安装不等于同意“开机自启”，静默写
 * /etc/systemd/system 在非 systemd、非 root、CI 环境里都会出问题，而且卸载时
 * unit 会残留。显式命令见 `dsh-access-hub install-service`。
 */
if (process.env.DSH_ACCESS_HUB_NO_HINT === '1') process.exit(0)
const globalInstall = process.env.npm_config_global === 'true' ||
  process.env.npm_config_location === 'global'
if (!globalInstall) process.exit(0)
process.stdout.write(`
[dsh-access-hub] 安装完成。常用操作：

  手动运行        dsh-access-hub --port 8787 --data-dir ./data --password <初始密码>
  查看全部配置    dsh-access-hub --help
                  （命令行 --flag 优先，否则读同名环境变量：--port ↔ HUB_HTTP_PORT）

  HTTPS           dsh-access-hub --https --port 443 \\
                    --tls-cert <fullchain.pem> --tls-key <privkey.pem>
  HTTP            dsh-access-hub --http --port 8787
                  规则：不给证书=HTTP；--tls-cert + --tls-key=HTTPS；
                  只给一个会启动报错；--http 忽略环境里的证书

  安装开机自启    sudo dsh-access-hub install-service --port 443 \\
                    --tls-cert <fullchain.pem> --tls-key <privkey.pem>
  卸载开机自启    sudo dsh-access-hub uninstall-service [--purge]
  只看 unit       dsh-access-hub print-unit
`)
