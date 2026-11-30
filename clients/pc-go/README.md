# dsh-access-pc（Go 客户端）

单文件、零运行时依赖的 PC 客户端启动器，Windows / Linux 通用。

它把 hub 的 Web 控制台（也就是 dsh web 本体）打开在一个 Chromium 系浏览器的**应用窗口**里：无地址栏、无标签栏，功能与布局完全等同 dsh web，插件 UI 也能原生渲染。

## 为什么是"启动器 + 浏览器"

- 要求是"独立二进制 + Windows/Linux 兼容"：纯 Go、`CGO_ENABLED=0` 交叉编译即得单文件；
- 嵌入式 WebView（WebView2/WebKitGTK）需要 CGO 与系统库，Linux 上等于"单文件 + 一堆依赖"，不满足这个要求；
- 窗口里加载的就是 dsh web，所以插件兼容性与浏览器完全一致。

## 用法

```bash
dsh-access-pc.exe                        # 用配置里的地址（默认 https://xrzhang.online）
dsh-access-pc.exe --hub https://example.com
dsh-access-pc.exe --window 1600x1000
dsh-access-pc.exe --check                # 只验证 hub 可达，不开窗口
dsh-access-pc.exe --print-config         # 打印配置路径与内容
dsh-access-pc.exe --version
```

配置存放在：

- Windows：`%APPDATA%\dsh-access\config.json`
- Linux：`~/.config/dsh-access/config.json`

可用环境变量 `DSH_ACCESS_CONFIG_DIR` 覆盖配置目录（便携模式/测试）。

浏览器 profile 默认放在配置目录下的 `browser-profile/`，与日常浏览器隔离，登录态不会串。

## 支持的环境

| 平台 | 需要的浏览器 |
|---|---|
| Windows 10/11 | Edge（系统自带）或 Chrome |
| Linux x86_64 / arm64 | `microsoft-edge`、`google-chrome`、`chromium` 任一 |

## 构建

```powershell
pwsh -File build.ps1
```

产物：

```
dist/dsh-access-pc.exe             # Windows amd64
dist/dsh-access-pc-linux-amd64     # Linux amd64
dist/dsh-access-pc-linux-arm64     # Linux arm64
```

`CGO_ENABLED=0`，无外部依赖。

## 已知限制

- Linux 产物是交叉编译的，未在真实 Linux 桌面上跑过；需要目标机装有 Chromium 系浏览器；
- 只支持 Chromium 系（`--app=` 是它特有的）；Firefox 没有等价的无边框模式；
- 不内置账号密码，登录在窗口里完成；忘记密码就点窗口里的"退出"重新登录。
