#!/usr/bin/env node
/**
 * npm bin：启动随包安装的 Electron，并把参数透传给 main.js。
 *
 * 不能直接 `require('electron')` 当入口跑：DSH 自己用 Electron 时会设置
 * ELECTRON_RUN_AS_NODE=1，继承下来会让 electron.exe 退化成普通 Node。
 */
const { spawn } = require('node:child_process')
const path = require('node:path')

if (process.argv.includes('--create-shortcut')) {
  const { main } = require('../scripts/shortcut.js')
  process.exit(main(process.argv.slice(2)))
}

const electronPath = require('electron')
const appDir = path.join(__dirname, '..')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_NO_ATTACH_CONSOLE
delete env.ELECTRON_ENABLE_STACK_DUMPING

const child = spawn(electronPath, [appDir, ...process.argv.slice(2)], { stdio: 'inherit', env })
child.on('exit', code => process.exit(code === null ? 0 : code))
child.on('error', error => {
  console.error(`[dsh-access-pc] 启动 Electron 失败: ${error.message}`)
  process.exit(1)
})
