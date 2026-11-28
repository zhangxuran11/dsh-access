/**
 * dsh-access PC 客户端（MVP）：用 Edge 的 WebView2 应用窗口打开 hub。
 *
 * 为什么不是 Tauri：本机没有 Rust 工具链，也没有 .NET；而 Edge 的 `--app=` 窗口
 * 本身就是 WebView2 容器，没有地址栏与浏览器 UI，功能与布局完全等同 dsh web。
 * 等工具链具备后，这个启动器可以整体替换为 Tauri 外壳，URL 与登录流程不变。
 *
 * 用法：
 *   node launcher.mjs --hub http://127.0.0.1:8787
 *   node launcher.mjs --hub https://access.example.com --window 1440x900
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'

/** 解析 --key value 形式的参数。 */
function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value && !value.startsWith('--')) {
      result[key] = value
      index += 1
    } else {
      result[key] = true
    }
  }
  return result
}

/** 按常见安装位置找 Edge（也允许 --edge 显式指定）。 */
function findEdge(explicit) {
  const candidates = [
    explicit,
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('找不到 Edge（msedge.exe），可用 --edge 指定路径')
}

/** 轮询 hub 是否可达。 */
async function waitForHub(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      if (response.status > 0) return true
    } catch {
      // 还没起来
    }
    await delay(500)
  }
  return false
}

const args = parseArgs(process.argv.slice(2))
const hub = String(args.hub ?? process.env.DSH_ACCESS_HUB ?? 'http://127.0.0.1:8787')
const edge = findEdge(typeof args.edge === 'string' ? args.edge : undefined)
const windowSize = String(args.window ?? '1440,900').replace('x', ',')

const profileDir = typeof args.profile === 'string'
  ? args.profile
  : join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'dsh-access-client')
try {
  mkdirSync(profileDir, { recursive: true })
} catch (error) {
  console.error(`无法创建窗口配置目录 ${profileDir}: ${error.message}`)
  process.exit(1)
}

if (!(await waitForHub(hub))) {
  console.error(`hub 不可达：${hub}（先启动 hub，或用 --hub 指定地址）`)
  process.exit(1)
}

const child = spawn(edge, [
  `--app=${hub}`,
  `--user-data-dir=${profileDir}`,
  `--window-size=${windowSize}`,
  '--no-first-run',
  '--no-default-browser-check',
], { detached: true, stdio: 'ignore' })

child.unref()
console.log(`已在 WebView2 应用窗口中打开 ${hub}`)
console.log(`窗口配置目录：${profileDir}`)
