#!/usr/bin/env node
/**
 * 可选：npm 全局安装时创建桌面/开始菜单快捷方式。
 *
 * 默认不创建，只提示；显式设置 DSH_ACCESS_PC_SHORTCUT=1 才创建：
 *   DSH_ACCESS_PC_SHORTCUT=1 npm i -g @sunshine-star/dsh-access-pc
 * 设 0 或 DSH_ACCESS_PC_NO_SHORTCUT=1 可关闭提示。
 */
const globalInstall = process.env.npm_config_global === 'true'
if (!globalInstall) process.exit(0)
if (process.env.DSH_ACCESS_PC_SHORTCUT === '0' || process.env.DSH_ACCESS_PC_NO_SHORTCUT === '1') process.exit(0)

if (process.env.DSH_ACCESS_PC_SHORTCUT === '1' || process.env.DSH_ACCESS_PC_SHORTCUT === 'desktop') {
  try {
    const { createShortcuts } = require('./shortcut.js')
    const created = createShortcuts({ desktop: true, menu: true })
    for (const item of created) console.log(`[dsh-access-pc] 已创建 ${item}`)
  } catch (error) {
    console.error(`[dsh-access-pc] 创建快捷方式失败：${error.message}`)
    console.error('[dsh-access-pc] 可稍后运行：dsh-access-pc --create-shortcut')
  }
} else {
  console.log('[dsh-access-pc] 想创建桌面图标：dsh-access-pc --create-shortcut（安装时设 DSH_ACCESS_PC_SHORTCUT=1 可自动创建）')
}
