// dsh-access PC 客户端（Electron 外壳）。
//
// 它不实现任何界面：窗口里加载的就是 hub 的控制台（dsh web 本体），
// 因此功能和布局与浏览器完全一致，插件 UI 也能原生渲染。
//
// 设计约束：
//   - 自带 Chromium，用户不需要装浏览器；
//   - 独立 userData 目录，登录态与日常浏览器隔离；
//   - 支持 Windows / Linux / macOS；
//   - 支持 --hub / --check / --version，并复用 ~/.dsh-access 或
//     %APPDATA%\dsh-access\config.json 里的配置（与 Go 客户端同一份）。
const { app, BrowserWindow, Menu, clipboard, ipcMain, shell, dialog } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const APP_NAME = 'dsh-access-pc'
const DEFAULT_HUB = 'http://127.0.0.1:8080'
const DEFAULT_WINDOW = '1440,900'

// 虚拟机/远程桌面/受限显卡环境下，硬件加速常常导致进程在 ready 前崩溃。
// 客户端只渲染一个网页，软件渲染足够，先关掉更稳。
app.disableHardwareAcceleration()
if (process.platform === 'win32') app.setAppUserModelId('com.sunshine-star.dsh-access')
app.setName('dsh-access-pc')
app.commandLine.appendSwitch('class', 'dsh-access-pc')

/** 解析 --key value 形式的参数。 */
function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    if (next && !next.startsWith('--')) {
      args[key] = next
      i += 1
    } else {
      args[key] = true
    }
  }
  return args
}

/** 配置目录：DSH_ACCESS_CONFIG_DIR 可覆盖，便于便携模式。 */
function configDir() {
  if (process.env.DSH_ACCESS_CONFIG_DIR) return process.env.DSH_ACCESS_CONFIG_DIR
  return path.join(app.getPath('appData'), 'dsh-access')
}

// 尽早把 userData 指向配置目录：单实例锁、缓存、Crashpad 都写在里面，
// 避免默认 %APPDATA% 在受限环境（容器/沙箱）下不可写导致启动即崩。
app.setPath('userData', path.join(configDir(), 'electron-profile'))

/** 读取与 Go 客户端共享的 config.json。 */
function loadConfig(dir) {
  const file = path.join(dir, 'config.json')
  let cfg = { hub: DEFAULT_HUB, window: DEFAULT_WINDOW, singleWindow: true }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (typeof parsed.hub === 'string' && parsed.hub) cfg.hub = parsed.hub
    if (typeof parsed.window === 'string' && parsed.window) cfg.window = parsed.window
    if (typeof parsed.singleWindow === 'boolean') cfg.singleWindow = parsed.singleWindow
  } catch {
    // 文件不存在或损坏：用默认值，下次启动会写回。
  }
  return { cfg, file }
}

/** 写回配置（失败不阻塞启动）。 */
function saveConfig(file, cfg) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`)
    fs.renameSync(`${file}.tmp`, file)
  } catch (error) {
    console.warn(`[${APP_NAME}] 配置未持久化: ${error.message}`)
  }
}

/** --check：只验证 hub 可达，不建窗口。 */
async function checkHub(hub) {
  try {
    const res = await fetch(`${hub.replace(/\/$/, '')}/login`, { redirect: 'manual' })
    if (res.status >= 400) {
      console.error(`[${APP_NAME}] hub 返回 ${res.status}`)
      return 1
    }
    console.log(`CHECK PASS  ${hub}`)
    return 0
  } catch (error) {
    console.error(`[${APP_NAME}] hub 不可达: ${error.message}`)
    return 1
  }
}

const args = parseArgs(process.argv.slice(2))

if (args.version) {
  console.log(`${APP_NAME} ${app.getVersion()} (electron ${process.versions.electron}, ${process.platform}/${process.arch})`)
  app.quit()
} else {
  // 单实例：第二次启动直接聚焦已有窗口。
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    let mainWindow = null

    if (args.check) {
      const dir = configDir()
      const { cfg } = loadConfig(dir)
      const hub = typeof args.hub === 'string' ? args.hub : cfg.hub
      app.whenReady().then(async () => {
        const code = await checkHub(hub)
        app.exit(code)
      })
    } else {
      app.on('second-instance', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore()
          mainWindow.focus()
        }
      })

      app.whenReady().then(() => {
        if (process.platform === 'linux') app.setDesktopName('dsh-access-pc.desktop')
        const dir = configDir()
        const { cfg, file } = loadConfig(dir)
        if (typeof args.hub === 'string') cfg.hub = args.hub
        if (typeof args.window === 'string') cfg.window = args.window.replace('x', ',')
        if (args['single-window'] === true) cfg.singleWindow = true
        if (args['multi-window'] === true) cfg.singleWindow = false
        saveConfig(file, cfg)

        const hubPrefix = () => cfg.hub.replace(/\/$/, '')
        const singleWindow = cfg.singleWindow === true
        const showStart = error => {
          if (!mainWindow || mainWindow.isDestroyed()) return
          const options = error ? { query: { error: String(error).slice(0, 200) } } : undefined
          void mainWindow.loadFile(path.join(__dirname, 'start.html'), options)
        }

        const fromStartPage = event => String(event.senderFrame?.url ?? '').startsWith('file://')
        ipcMain.handle('start:get', event => {
          if (!fromStartPage(event)) throw new Error('forbidden')
          return cfg.hub
        })
        ipcMain.on('app:show-start', () => showStart())
        ipcMain.handle('start:connect', (event, value) => {
          if (!fromStartPage(event)) throw new Error('forbidden')
          const hub = String(value ?? '').trim().replace(/\/$/, '')
          let parsed
          try {
            parsed = new URL(hub)
          } catch {
            throw new Error('地址格式不正确，需要 http:// 或 https://')
          }
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('只支持 http/https 地址')
          }
          cfg.hub = hub
          saveConfig(file, cfg)
          if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(cfg.hub)
          return true
        })

        const HOST_BUTTON_ID = '__dsh_access_back'
        const installHostBackButton = contents => {
          let url
          try { url = new URL(contents.getURL()) } catch { return }
          if (!url.pathname.startsWith('/h/')) return
          contents.executeJavaScript(`(() => {
            if (document.getElementById('${HOST_BUTTON_ID}')) return
            const button = document.createElement('button')
            button.id = '${HOST_BUTTON_ID}'
            button.type = 'button'
            button.title = '返回主机列表'
            button.textContent = String.fromCharCode(8592)
            Object.assign(button.style, {
              position: 'fixed', right: '10px', top: '50%', transform: 'translateY(-50%)',
              width: '38px', height: '38px', borderRadius: '19px',
              border: '1px solid rgba(124,156,255,.55)', background: 'rgba(20,27,49,.88)',
              color: '#e8ecf7', fontSize: '18px', lineHeight: '1', cursor: 'pointer',
              zIndex: '2147483647', boxShadow: '0 6px 20px rgba(0,0,0,.35)',
              backdropFilter: 'blur(6px)',
            })
            button.addEventListener('click', () => { location.href = '/hosts' })
            document.body.appendChild(button)
          })()`, true).catch(() => {})
        }

        const LOGIN_BACK_ID = '__dsh_connect_back'
        const installLoginBackButton = contents => {
          let url
          try { url = new URL(contents.getURL()) } catch { return }
          if (url.pathname !== '/login' && url.pathname !== '/login/') return
          contents.executeJavaScript(`(() => {
            if (document.getElementById('${LOGIN_BACK_ID}')) return
            const button = document.createElement('button')
            button.id = '${LOGIN_BACK_ID}'
            button.type = 'button'
            button.title = '返回连接页'
            button.textContent = String.fromCharCode(8592)
            Object.assign(button.style, {
              position: 'fixed', left: '10px', top: '50%', transform: 'translateY(-50%)',
              width: '38px', height: '38px', borderRadius: '19px',
              border: '1px solid rgba(124,156,255,.55)', background: 'rgba(20,27,49,.88)',
              color: '#e8ecf7', fontSize: '18px', lineHeight: '1', cursor: 'pointer',
              zIndex: '2147483647', boxShadow: '0 6px 20px rgba(0,0,0,.35)',
              backdropFilter: 'blur(6px)',
            })
            button.addEventListener('click', () => { window.start?.back?.() })
            document.body.appendChild(button)
          })()`, true).catch(() => {})
        }

        app.on('web-contents-created', (_event, contents) => {
          // 右键菜单：导航、链接、编辑、检查元素。
          contents.on('context-menu', (_event, params) => {
            if (contents.getURL().startsWith('file://')) return
            const window = BrowserWindow.fromWebContents(contents)
            if (!window || window.isDestroyed()) return
            const items = [
              {
                label: '主机列表',
                click: () => {
                  if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(cfg.hub)
                },
              },
              {
                label: '返回',
                enabled: Boolean(contents.navigationHistory?.canGoBack?.()),
                click: () => contents.navigationHistory?.goBack?.(),
              },
              { label: '设置 Hub 地址…', click: () => showStart() },
              { label: '刷新', click: () => contents.reload() },
              { type: 'separator' },
            ]
            if (params.linkURL) {
              items.push({ label: '在浏览器中打开链接', click: () => { void shell.openExternal(params.linkURL) } })
              items.push({ label: '复制链接地址', click: () => { clipboard.writeText(params.linkURL) } })
              items.push({ type: 'separator' })
            }
            if (params.isEditable) {
              items.push(
                { role: 'cut', label: '剪切' },
                { role: 'copy', label: '复制' },
                { role: 'paste', label: '粘贴' },
                { role: 'selectAll', label: '全选' },
              )
            } else if (params.selectionText) {
              items.push({ role: 'copy', label: '复制' })
            } else {
              items.push({ label: '复制页面地址', click: () => { clipboard.writeText(contents.getURL()) } })
            }
            items.push({ type: 'separator' })
            items.push({ label: '检查元素', click: () => contents.inspectElement(params.x, params.y) })
            Menu.buildFromTemplate(items).popup({ window })
          })

          contents.on('did-finish-load', () => { installHostBackButton(contents); installLoginBackButton(contents) })
          contents.on('did-navigate-in-page', () => { installHostBackButton(contents); installLoginBackButton(contents) })
          // 单窗口模式下没有浏览器工具栏，Alt+← 用来回主机列表。
          contents.on('before-input-event', (event, input) => {
            if (input.type !== 'keyDown') return
            if ((input.control || input.meta) && input.key === ',') {
              event.preventDefault()
              showStart()
              return
            }
            if (!input.alt || input.key !== 'ArrowLeft') return
            event.preventDefault()
            if (contents.navigationHistory?.canGoBack?.()) contents.navigationHistory.goBack()
          })
          contents.setWindowOpenHandler(({ url }) => {
            if (!url.startsWith(hubPrefix())) {
              void shell.openExternal(url)
              return { action: 'deny' }
            }
            if (singleWindow) {
              void contents.loadURL(url)
              return { action: 'deny' }
            }
            return {
              action: 'allow',
              // 关键：关闭账号/列表窗口时，不连带关掉已打开的 DSH 窗口。
              outlivesOpener: true,
              overrideBrowserWindowOptions: {
                autoHideMenuBar: true,
                backgroundColor: '#0b1220',
                webPreferences: {
                  contextIsolation: true,
                  nodeIntegration: false,
                  sandbox: true,
                },
              },
            }
          })
        })

        const [width, height] = cfg.window.split(',').map(Number)
        mainWindow = new BrowserWindow({
          width: Number.isFinite(width) ? width : 1440,
          height: Number.isFinite(height) ? height : 900,
          minWidth: 960,
          minHeight: 640,
          title: 'DSH Access',
          icon: path.join(__dirname, 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
          backgroundColor: '#0b1220',
          autoHideMenuBar: true,
          webPreferences: {
            preload: path.join(__dirname, 'start-preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        })

        // 加载失败时给出可读提示，而不是白屏。
        mainWindow.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
          if (isMainFrame === false) return
          if (code === -3) return // 主动导航取消
          // 连接失败：先回到连接页（可编辑地址），再弹提示。
          showStart(`${description}（${code}）`)
          void dialog.showMessageBox(mainWindow, {
            type: 'error',
            title: '无法连接 Hub',
            message: `连接失败：${description}（${code}）`,
            detail: `${url}\n\n请检查地址与网络，修改后重试。`,
            buttons: ['返回连接页'],
            defaultId: 0,
          })
          console.error(`[${APP_NAME}] 加载失败 ${code} ${description} ${url}`)
        })

        const goHome = () => {
          if (mainWindow && !mainWindow.isDestroyed()) void mainWindow.loadURL(cfg.hub)
        }
        const goBack = () => {
          const target = BrowserWindow.getFocusedWindow() ?? mainWindow
          const history = target?.webContents?.navigationHistory
          if (history?.canGoBack?.()) history.goBack()
        }
        Menu.setApplicationMenu(Menu.buildFromTemplate([{
          label: '导航',
          submenu: [
            { label: '返回', accelerator: 'Alt+Left', click: goBack },
            { label: '主机列表', accelerator: 'Alt+H', click: goHome },
            { label: '设置 Hub 地址…', accelerator: 'CmdOrCtrl+,', click: showStart },
            { type: 'separator' },
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        }]))

        const explicitHub = typeof args.hub === 'string'
        if (args.connect === true || explicitHub) {
          void mainWindow.loadURL(cfg.hub)
        } else {
          showStart()
        }
        console.log(`[${APP_NAME}] 已打开 ${cfg.hub}（配置 ${file}）`)

        app.on('window-all-closed', () => app.quit())
      })
    }
  }
}
