#!/usr/bin/env node
/**
 * npm 全局安装时默认创建桌面 / 开始菜单快捷方式。
 *
 * 跳过：
 *   DSH_ACCESS_PC_NO_SHORTCUT=1  或  DSH_ACCESS_PC_SHORTCUT=0
 * CI 环境自动跳过。
 */
const globalInstall = process.env.npm_config_global === 'true'
if (!globalInstall) process.exit(0)
if (process.env.CI) process.exit(0)
if (process.env.DSH_ACCESS_PC_NO_SHORTCUT === '1' || process.env.DSH_ACCESS_PC_SHORTCUT === '0') {
  process.exit(0)
}

try {
  const { createShortcuts } = require('./shortcut.js')
  const created = createShortcuts({ desktop: true, menu: true })
  for (const item of created) console.log(`[dsh-access-pc] 已创建 ${item}`)
} catch (error) {
  console.error(`[dsh-access-pc] 创建快捷方式失败：${error.message}`)
  console.error('[dsh-access-pc] 可稍后运行：dsh-access-pc --create-shortcut')
}
