// 环境自检：打印会干扰 Electron 的变量与关键版本，便于排查启动问题。
const fs = require('node:fs')
const path = require('node:path')

let electronVersion = 'unknown'
try {
  electronVersion = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'electron', 'package.json'), 'utf8')).version
} catch {
  // 未安装依赖时忽略
}

const blocked = ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_ENABLE_STACK_DUMPING']
console.log(`electron: ${electronVersion}`)
console.log(`node:     ${process.version}`)
console.log(`platform: ${process.platform}/${process.arch}`)

let conflicts = 0
for (const name of blocked) {
  if (process.env[name] !== undefined) {
    conflicts += 1
    console.log(`冲突变量: ${name}=${process.env[name]} → 启动脚本会自动清除`)
  }
}
if (conflicts === 0) console.log('没有发现会干扰 Electron 的环境变量')

const electronPath = require('electron')
console.log(`electron 可执行文件: ${electronPath}`)
console.log(`存在: ${fs.existsSync(electronPath)}`)
