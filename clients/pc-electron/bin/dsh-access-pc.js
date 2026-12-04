#!/usr/bin/env node
/**
 * npm bin：启动随包安装的 Electron，并把参数透传给 main.js。
 * 不能直接 `require('electron')` 当入口跑：DSH 自己用 Electron 时会设置
 * ELECTRON_RUN_AS_NODE=1，继承下来会让 electron.exe 退化成普通 Node。
 */
const fs = require('node:fs')
const { spawn, spawnSync } = require('node:child_process')
const path = require('node:path')

if (process.argv.includes('--create-shortcut')) {
  const { main } = require('../scripts/shortcut.js')
  process.exit(main(process.argv.slice(2)))
}

function electronPackageDir() {
  try {
    return path.dirname(require.resolve('electron/package.json'))
  } catch {
    return ''
  }
}

function electronBinaryFromPackage() {
  const dir = electronPackageDir()
  if (!dir) return ''
  const relative = process.platform === 'win32'
    ? ['dist', 'electron.exe']
    : process.platform === 'darwin'
      ? ['dist', 'Electron.app', 'Contents', 'MacOS', 'Electron']
      : ['dist', 'electron']
  const candidate = path.join(dir, ...relative)
  return fs.existsSync(candidate) ? candidate : ''
}

function loadElectron() {
  try {
    const resolved = require('electron')
    return typeof resolved === 'string' && resolved ? resolved : ''
  } catch {
    return ''
  }
}

/** Electron 的 postinstall 被 pnpm 拦掉时，二进制和 path.txt 都不存在；这里补装一次。 */
function ensureElectron() {
  let binary = loadElectron()
  if (binary) return binary
  binary = electronBinaryFromPackage()
  if (binary) return binary

  const dir = electronPackageDir()
  const installScript = dir ? path.join(dir, 'install.js') : ''
  if (installScript && fs.existsSync(installScript)) {
    console.error('[dsh-access-pc] Electron 未安装完整（pnpm 默认会拦截安装脚本），正在补装…')
    const result = spawnSync(process.execPath, [installScript], { cwd: dir, stdio: 'inherit' })
    if (result.status !== 0) {
      console.error(`[dsh-access-pc] electron/install.js 退出码 ${result.status}`)
    }
    binary = loadElectron() || electronBinaryFromPackage()
    if (binary) return binary
  }

  console.error('[dsh-access-pc] Electron 仍然不可用。pnpm 用户请执行：')
  console.error('  pnpm approve-builds    # 勾选 electron')
  console.error('  # 或者：pnpm rebuild electron')
  console.error('也可以先删除 node_modules/electron 后重新安装。')
  process.exit(1)
}

const electronPath = ensureElectron()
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
