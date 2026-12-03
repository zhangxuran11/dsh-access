#!/usr/bin/env node
/**
 * 创建桌面 / 开始菜单快捷方式（无需管理员权限）。
 *
 * 用法：
 *   dsh-access-pc --create-shortcut           # 桌面 + 开始菜单
 *   dsh-access-pc --create-shortcut --desktop # 只建桌面
 *
 * 也支持安装时自动创建：DSH_ACCESS_PC_SHORTCUT=1 npm i -g ...
 */
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const APP_NAME = 'DSH Access'
const appDir = path.join(__dirname, '..')
const iconIco = path.join(appDir, 'assets', 'icon.ico')
const iconPng = path.join(appDir, 'assets', 'icon.png')

function electronBinary() {
  // npm 先跑本包 postinstall、再跑 electron 的下载脚本，此时 require('electron')
  // 可能还没有 path.txt，返回 undefined；直接按标准布局给出预期路径。
  const expected = path.join(
    appDir,
    'node_modules',
    'electron',
    'dist',
    process.platform === 'win32'
      ? 'electron.exe'
      : process.platform === 'darwin'
        ? path.join('Electron.app', 'Contents', 'MacOS', 'Electron')
        : 'electron',
  )
  if (fs.existsSync(expected)) return expected
  try {
    const resolved = require('electron')
    if (typeof resolved === 'string' && resolved) return resolved
  } catch {
    // 忽略：用预期路径
  }
  return expected
}

function desktopDir() {
  return process.env.DSH_ACCESS_SHORTCUT_DIR || path.join(os.homedir(), 'Desktop')
}

function startMenuDir() {
  return process.env.DSH_ACCESS_START_MENU_DIR ||
    path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
      'Microsoft', 'Windows', 'Start Menu', 'Programs')
}

function createWindowsLink(lnkPath) {
  fs.mkdirSync(path.dirname(lnkPath), { recursive: true })
  const script = `
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut($env:SHORTCUT_LNK)
$sc.TargetPath = $env:SHORTCUT_TARGET
$sc.Arguments = $env:SHORTCUT_ARGS
$sc.WorkingDirectory = $env:SHORTCUT_WD
$sc.IconLocation = $env:SHORTCUT_ICON
$sc.Description = 'DSH Access - remote DSH client'
$sc.Save()
`
  const env = {
    ...process.env,
    SHORTCUT_LNK: lnkPath,
    SHORTCUT_TARGET: electronBinary(),
    SHORTCUT_ARGS: `"${appDir}"`,
    SHORTCUT_WD: appDir,
    SHORTCUT_ICON: iconIco,
  }
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env,
    encoding: 'utf8',
  })
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || '创建快捷方式失败').trim())
  return lnkPath
}

function desktopEntry() {
  const electron = electronBinary()
  return `[Desktop Entry]
Type=Application
Name=${APP_NAME}
Comment=Remote DSH client
Exec="${electron}" "${appDir}"
Icon=dsh-access-pc
Terminal=false
Categories=Network;RemoteAccess;
StartupWMClass=dsh-access-pc
`
}

function markTrusted(file) {
  try {
    spawnSync('gio', ['set', file, 'metadata::trusted', 'true'], { stdio: 'ignore' })
  } catch {
    // 没有 gio 或非 GNOME 环境，忽略。
  }
}

function installLinuxIcon() {
  const home = os.homedir()
  const sizes = [
    [256, path.join(appDir, 'assets', 'icon-256.png')],
    [512, path.join(appDir, 'assets', 'icon-512.png')],
  ]
  for (const [size, source] of sizes) {
    if (!fs.existsSync(source)) continue
    const target = path.join(home, '.local', 'share', 'icons', 'hicolor', `${size}x${size}`, 'apps', 'dsh-access-pc.png')
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
    fs.chmodSync(target, 0o644)
  }
  try {
    spawnSync('gtk-update-icon-cache', ['-f', '-t', path.join(home, '.local', 'share', 'icons', 'hicolor')], { stdio: 'ignore' })
  } catch {
    // 忽略
  }
}

function createLinuxEntry(targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  installLinuxIcon()
  fs.writeFileSync(targetPath, desktopEntry())
  fs.chmodSync(targetPath, 0o755)
  markTrusted(targetPath)
  return targetPath
}

/**
 * @param {{ desktop?: boolean, menu?: boolean }} options
 * @returns {string[]} 创建的路径。
 */
function createShortcuts({ desktop = true, menu = true } = {}) {
  const created = []
  if (process.platform === 'win32') {
    if (desktop) created.push(createWindowsLink(path.join(desktopDir(), `${APP_NAME}.lnk`)))
    if (menu) created.push(createWindowsLink(path.join(startMenuDir(), `${APP_NAME}.lnk`)))
    return created
  }
  if (process.platform === 'linux') {
    const base = path.join(os.homedir(), '.local', 'share', 'applications')
    const entry = path.join(base, 'dsh-access-pc.desktop')
    created.push(createLinuxEntry(entry))
    try {
      spawnSync('update-desktop-database', [base], { stdio: 'ignore' })
    } catch {
      // 忽略
    }
    if (desktop) {
      const desktopPath = path.join(desktopDir(), 'dsh-access-pc.desktop')
      try {
        fs.copyFileSync(entry, desktopPath)
        fs.chmodSync(desktopPath, 0o755)
        markTrusted(desktopPath)
        created.push(desktopPath)
      } catch {
        // 没有桌面目录就只留应用菜单项。
      }
    }
    return created
  }
  throw new Error(`暂不支持 ${process.platform} 的快捷方式；macOS 可把 Electron 应用拖入 Applications`)
}

function main(argv = process.argv.slice(2)) {
  const desktop = argv.includes('--desktop') || !argv.includes('--menu-only')
  const menu = !argv.includes('--desktop')
  try {
    const created = createShortcuts({ desktop, menu })
    for (const item of created) console.log(`已创建 ${item}`)
    return 0
  } catch (error) {
    console.error(`[${APP_NAME}] ${error.message}`)
    return 1
  }
}

if (require.main === module) process.exit(main())

module.exports = { createShortcuts, main }
