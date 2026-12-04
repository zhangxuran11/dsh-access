# dsh-access-pc（Electron 客户端）

PC 客户端外壳：把 hub 的控制台（即 dsh web 本体）装进一个**独立桌面窗口**。
窗口里加载的就是网页本身，所以功能、布局、插件 UI 与浏览器完全一致——我们只负责窗口、配置和登录态隔离。

## 为什么是 Electron

- 官方 DSH Desktop 也是 Electron，技术栈一致；
- 自带 Chromium，用户不需要装浏览器，Windows/Linux/macOS 行为一致；
- 我们的客户端只做"打开一个 URL"，不需要写前端。

代价：每个平台约 150MB（Chromium 随包分发）。

## 运行

```bash
cd clients/pc-electron
npm install           # 首次，下载 Electron（国内可用 ELECTRON_MIRROR 镜像）
npm start             # 打开窗口（默认 hub: http://127.0.0.1:8080）
npm start -- --hub http://10.168.1.185:8080
npm start -- --settings   # 直接打开 Hub 地址设置
node_modules/.bin/electron . --check     # 只验 hub 可达，不开窗口
```

首次运行会把配置写到：

- Windows：`%APPDATA%\dsh-access\config.json`
- Linux：`~/.config/dsh-access/config.json`

可用 `DSH_ACCESS_CONFIG_DIR` 覆盖（便携模式）。浏览器/Electron 的 `userData` 放在同目录下的 `electron-profile/`，与日常浏览器隔离。

## 从 npm 安装

```bash
npm i -g @sunshine-star/dsh-access-pc
dsh-access-pc --hub http://10.168.1.185:8080

# 或免安装（首次会下载 Electron）
npx -y @sunshine-star/dsh-access-pc --hub http://10.168.1.185:8080
```

`npm i -g` 全局安装会**默认创建**桌面图标 + 开始菜单（Windows；Linux 为应用菜单 + 桌面）。
不想创建：`DSH_ACCESS_PC_NO_SHORTCUT=1 npm i -g ...`；装完也可以手动：

```bash
dsh-access-pc --create-shortcut           # 桌面 + 开始菜单
dsh-access-pc --create-shortcut --desktop # 只建桌面
```

包内含 Electron（约 100MB）；国内可设
`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/` 加速下载。

### pnpm 安装

pnpm 10 默认拦截依赖的安装脚本，Electron 的下载脚本不跑就会报
`Electron failed to install correctly`。装完执行一次：

```bash
pnpm approve-builds      # 勾选 electron
# 或者
pnpm rebuild electron
```

新版 `dsh-access-pc` 启动时如果发现 Electron 不完整，会自动执行一次
`node_modules/electron/install.js` 补装；仍然失败才提示上面两条命令。

## 连接 Hub

- 启动先显示**“连接 Hub”整页**（不是弹窗），输入框从配置文件加载当前值，首次默认 `http://127.0.0.1:8080`；
- 确认地址后点“连接”，进入 hub 的登录界面；
- 进入后按 **Ctrl+,** 或菜单“导航 → 设置 Hub 地址…”回到该页；
- `--connect` 跳过连接页直接连；`--hub <url>` 指定地址并直接连。

配置文件：Windows `%APPDATA%\dsh-access\config.json`，Linux `~/.config/dsh-access/config.json`。

## 窗口行为

- **默认单窗口**：点“打开”在同一个窗口加载 DSH 页面；主机页**右侧边缘有悬浮“←”按钮**，点击回主机列表
  （`Alt+←` 返回、`Alt+H` 也回主机列表）
  （菜单栏默认隐藏，按一下 `Alt` 可显示“导航”菜单）；
- 需要账号页与多个 DSH 页并存：`npm start -- --multi-window`（或配置 `"singleWindow": false`），
  新窗口独立于打开者，关掉账号页不会连带关掉已打开的 DSH 窗口（`outlivesOpener`）；
- 站外链接交给系统浏览器；**右键菜单**提供：主机列表 / 返回 / 刷新 / 复制页面地址 / 检查元素，
  链接上额外有“在浏览器中打开链接”“复制链接地址”，输入框内为剪切/复制/粘贴/全选。

## 与 Go 客户端的关系

两者共用同一份 `config.json` 格式与同一组参数（`--hub`、`--window`、`--check`、`--version`）：

- **Go 版**：5.5MB，调用系统 Edge/Chrome，适合"用户已经有浏览器"的场景；
- **Electron 版**：~150MB，自带 Chromium，适合"双击即用、不依赖环境"的场景。

可以同时存在，按分发对象选。

## 安全设置

- `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`；
- 站外链接交给系统浏览器（`shell.openExternal`），不在窗口内导航；
- 不做任何注入，页面内容完全来自 hub。

## 已知限制

- 未做打包（electron-builder/forge）；当前是 `npm start` 运行。要出安装包，下一步加 `electron-builder` 配置；
- 未做托盘、开机自启、自动更新；
- 窗口标题固定 "DSH Access"，不跟随页面。
