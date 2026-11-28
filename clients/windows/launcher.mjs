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
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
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

/**
 * 无窗口自检：按窗口将要走的同一组 URL，验证 hub 登录与主机列表可用。
 * 用途：无桌面会话的环境（CI、远程 shell）也能证明"客户端打开的是可用页面"。
 */
async function checkShell(hubUrl, password) {
  let ok = true
  const say = (name, pass, detail) => {
    ok &&= pass
    console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? `  ${detail}` : ''}`)
  }

  const loginPage = await fetch(`${hubUrl}/login`)
  const loginHtml = await loginPage.text()
  say('登录页可加载', loginPage.status === 200 && loginHtml.includes('password'),
    `status=${loginPage.status} bytes=${loginHtml.length}`)

  const form = new URLSearchParams({ password })
  const login = await fetch(`${hubUrl}/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  })
  const cookies = login.headers.getSetCookie?.() ?? []
  const cookie = cookies.map(line => line.split(';')[0]).join('; ')
  say('登录成功', login.status === 303 && cookie.includes('hub_session'),
    `status=${login.status}`)

  const hosts = await fetch(`${hubUrl}/hosts`, { headers: { cookie } })
  const hostsHtml = await hosts.text()
  // 无主机在线时页面是空态，没有 /h/ 链接，仍算可用。
  const hostsUsable = hosts.status === 200 && (hostsHtml.includes('/h/') || /host/i.test(hostsHtml))
  say('主机列表可加载', hostsUsable, `status=${hosts.status} bytes=${hostsHtml.length}`)

  console.log(`\n${ok ? 'CHECK PASS' : 'CHECK FAIL'}（窗口将打开 ${hubUrl}）`)
  return ok
}

const args = parseArgs(process.argv.slice(2))
const hub = String(args.hub ?? process.env.DSH_ACCESS_HUB ?? 'http://127.0.0.1:8787')

/** 确保 hub 可用；带 --hub-start 时由启动器拉起仓库内的 hub。 */
async function ensureHub() {
  if (await waitForHub(hub)) return true
  if (!args['hub-start']) {
    console.error(`hub 不可达：${hub}（先启动 hub，或用 --hub-start 让启动器拉起）`)
    return false
  }
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
  const hubEntry = join(root, 'hub', 'index.js')
  if (!existsSync(hubEntry)) {
    console.error(`--hub-start 找不到 hub 入口：${hubEntry}`)
    return false
  }
  spawn(process.execPath, [hubEntry], { detached: true, stdio: 'ignore', cwd: root }).unref()
  console.log(`已启动 hub（${hubEntry}），等待就绪…`)
  return waitForHub(hub, 20_000)
}
if (args.check) {
  if (!(await ensureHub())) process.exit(1)
  const ok = await checkShell(hub, String(args.password ?? process.env.HUB_PASSWORD ?? 'dsh-dev'))
  process.exit(ok ? 0 : 1)
}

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

if (!(await ensureHub())) process.exit(1)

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
