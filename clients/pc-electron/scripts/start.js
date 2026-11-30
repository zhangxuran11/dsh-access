// 启动包装：清掉会破坏 Electron 的继承环境变量后，再拉起真正的 electron。
//
// 背景：DSH 自身用 Electron 跑 Node 时会设置 ELECTRON_RUN_AS_NODE=1，
// 这个变量被终端继承后，electron.exe 会退化成普通 Node，
// require('electron') 只返回可执行文件路径，主进程直接失败且没有输出。
const { spawn } = require('node:child_process')

const electronPath = require('electron')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_NO_ATTACH_CONSOLE
delete env.ELECTRON_ENABLE_STACK_DUMPING

const args = ['.', ...process.argv.slice(2)]
const child = spawn(electronPath, args, { stdio: 'inherit', env })
child.on('exit', code => process.exit(code === null ? 0 : code))
child.on('error', error => {
  console.error(`[dsh-access-pc] 启动 Electron 失败: ${error.message}`)
  process.exit(1)
})
