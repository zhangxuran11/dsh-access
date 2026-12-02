#!/usr/bin/env node
/**
 * 全局安装后的提示：只打印一行，不写任何系统文件。
 *
 * 不在这里自动装 systemd 服务：npm 安装不等于同意“开机自启”，静默写
 * /etc/systemd/system 在非 systemd、非 root、CI 环境里都会出问题，而且卸载时
 * unit 会残留。显式命令见 `dsh-access-hub install-service`。
 */
if (process.env.DSH_ACCESS_HUB_NO_HINT === '1') process.exit(0)
const globalInstall = process.env.npm_config_global === 'true' ||
  process.env.npm_config_location === 'global'
if (!globalInstall) process.exit(0)
process.stdout.write(
  '[dsh-access-hub] 需要开机自启？运行：sudo dsh-access-hub install-service\n',
)
