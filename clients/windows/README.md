# dsh-access-windows（PC 客户端）

> 本目录当前是 **MVP 启动器**，不是最终的 Tauri 工程：`docs/仓库结构.md` 规划它将来作为 `clients/windows/` 子模块接入独立仓库。

## 为什么先用 Edge 应用窗口

- 本机没有 Rust 工具链（Tauri 需要），也没有 .NET SDK；
- Edge 的 `--app=<url>` 启动的就是 **WebView2 容器**：无地址栏、无浏览器 UI，功能与布局完全等同 dsh web；
- 登录态落在独立 profile 目录（`%LOCALAPPDATA%\dsh-access-client`），与用户日常浏览器隔离。

等工具链具备后，把启动器换成 Tauri 外壳即可，URL、登录流程与 hub 契约都不变。

## 用法

```powershell
# 启动 hub 后
.\dsh-access.cmd --hub http://127.0.0.1:8787

# 自定义窗口尺寸
.\dsh-access.cmd --hub http://127.0.0.1:8787 --window 1600x1000

# 指定 Edge 路径（非常规安装位置）
.\dsh-access.cmd --hub http://127.0.0.1:8787 --edge "D:\Edge\msedge.exe"
```

也可以设置环境变量 `DSH_ACCESS_HUB` 免去每次传参。

启动器会先轮询 hub 是否可达（15s），再拉起窗口；hub 没起来时会明确报错而不是弹一个空白页。

## 与 dsh web 的关系

窗口里加载的就是 hub 转发的 dsh web 页面：会话列表、输入框、工具卡片、审批弹窗全部由 dsh 自身渲染，客户端不重写任何 UI，因此"布局按 dsh web"是结构性保证，不是模仿。

## 后续（W0–W4）

| 阶段 | 内容 |
|---|---|
| W0 | 本 MVP：WebView2 窗口 + hub 登录 + 打开主机 |
| W1 | 主机列表、多主机切换、托盘、单实例、深链 |
| W2 | 常驻事件、Toast、审批提醒 |
| W3 | MSIX/NSIS 打包、代码签名、自动更新 |
| W4 | 加固：权限、日志、ARM64、高 DPI、睡眠唤醒 |

详见 [../../docs/windows客户端.md](../../docs/windows客户端.md)。
