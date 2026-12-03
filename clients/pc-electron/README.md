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
npm start             # 打开窗口
npm start -- --hub https://xrzhang.online
node_modules/.bin/electron . --check     # 只验 hub 可达，不开窗口
```

首次运行会把配置写到：

- Windows：`%APPDATA%\dsh-access\config.json`
- Linux：`~/.config/dsh-access/config.json`

可用 `DSH_ACCESS_CONFIG_DIR` 覆盖（便携模式）。浏览器/Electron 的 `userData` 放在同目录下的 `electron-profile/`，与日常浏览器隔离。

## 窗口行为

- 站内链接默认在**新窗口**打开（hub 的“打开”是 `target=_blank`）：账号/主机列表窗口保留，方便切换主机；
- 新窗口**独立于打开者**：关掉账号页不会连带关掉已打开的 DSH 窗口（`outlivesOpener`）；
- 想让所有页面都在同一个窗口：`npm start -- --single-window`（或配置 `"singleWindow": true`），
  同窗口内可用 `Alt+←` 回到主机列表；
- 站外链接交给系统浏览器。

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
