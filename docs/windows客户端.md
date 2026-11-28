# Windows 客户端实现计划（草案）

> 状态：draft，2026-11-28。独立仓库：`dsh-access-windows`（`clients/windows/`）。
> 定位：Windows 10/11 桌面壳，不实现 DSH 业务；复用 hub 账号、主机列表、票据与 Host 页面。
> 关联：[fleet 网关](fleet网关.md) · [接口契约](接口契约.md) · [hub API](../contracts/v1/hub-api.yaml)

## 1. 目标与边界

做：

- 账号登录、主机列表、多主机切换
- WebView2 打开 `https://<hostId>.dsh-access.example`，按票据进入
- 托盘常驻、Windows Toast 通知、点击聚焦到对应主机/会话
- 设备密钥（Windows DPAPI / Credential Manager）、单实例、深链、自动更新
- 代理、高 DPI、多显示器、睡眠唤醒、ARM64

不做：

- 不内嵌 DSH 业务 API、不做审批裁决（页面内完成）
- 不监听公网端口、不做 NAT 穿透
- 不实现 hub 的账号/票据逻辑

## 2. 技术栈

| 方案 | 优点 | 代价 | 结论 |
|---|---|---|---|
| **Tauri 2 + WebView2** | 安装包小（约 5–15 MB）、Rust 后端可调 DPAPI/托盘/通知/深链、可扩展 macOS/Linux | 需要少量 Rust；WebView2 版本差异需测 | **推荐** |
| WinUI 3 + WebView2 | Windows 原生集成最好、MSIX | UI 代码多、跨平台为零 | 备选（重原生体验时） |
| Electron | 团队栈最熟、开发最快 | 包约 150 MB、内存高、攻击面大 | 备选（赶工期时） |

**决策 D10 = Tauri 2 + WebView2**，前提是接受 Rust 后端；不接受则退 Electron，壳层职责不变。

## 3. 架构

```
┌──────────────── Windows 客户端（Tauri）────────────────┐
│  Rust 后端                                             │
│   · 单实例 / 托盘 / 通知 / 深链 / 自动更新              │
│   · 设备密钥（DPAPI 或 Credential Manager）            │
│   · hub 控制面 HTTP 客户端（Bearer 会话）              │
│  WebView2（每个 host 一个 profile/窗口）                │
│   · 加载 <hostId>.dsh-access.example 的 DSH 页面        │
│   · 页面内的 DSH GUI、审批、终端                        │
└──────────────────────────┬──────────────────────────────┘
                           │ HTTPS / WSS
                    hub（Ubuntu，见 [deploy/ubuntu.md](../deploy/ubuntu.md)）
```

### 3.1 登录

1. 客户端生成 Ed25519 设备密钥（私钥用 DPAPI 包裹，存 `%LOCALAPPDATA%`）。
2. 打开**系统浏览器**登录 hub（passkey/OTP）。优先 **device code**：客户端展示 `userCode` 并打开 `verificationUri`；用户在浏览器确认后，客户端轮询 `/fleet/auth/device/token` 换 Bearer 会话。备选 PKCE + `dsh-access://auth/callback`。
3. 拿到 `hubSession`（Bearer）后 `POST /fleet/devices` 注册设备公钥。
4. 若 passkey 在 WebView2 中不可用，仍走系统浏览器；不要把 passkey 强绑到内嵌页。

> hub 控制面已含设备码接口（[hub-api.yaml](../contracts/v1/hub-api.yaml) 的 `/fleet/auth/device/*`）；Windows 客户端不依赖浏览器 cookie。

### 3.2 打开主机

1. `GET /fleet/hosts` 拿列表与 `publicHost`。
2. 选中主机 → `GET /fleet/hosts/{id}/ticket?deviceId=` 拿 `url`（`?__dshat=…`）。
3. WebView2 打开该 URL；Host 验签、种设备 cookie、302 到干净地址；后续页面同源。
4. 多主机：每个 host 独立 WebView2 profile（cookie 隔离），窗口/标签可切换。

### 3.3 通知与托盘

- 托盘常驻时保持一条到 hub 的 `GET /fleet/events`（SSE，必要时 WebSocket 升级），收到 `approval.requested` / `turn.finished` / `error` 弹 Toast。
- 点击 Toast → 深链 `dsh-access://host/<hostId>/session/<sessionId>` → 聚焦对应 WebView2 并导航。
- **限制**：应用未运行时收不到通知；v1 不接 WNS（需要 MSIX/Store 身份与 Azure），后续再评估。
- 审批仍在页面里完成；Windows 不需要鸿蒙那样的原生审批卡。

## 4. 安全

- 设备私钥只存 DPAPI 保护的文件或 Credential Manager；不进 WebView2 localStorage。
- WebView2 使用独立用户数据目录，按 host 隔离；禁止任意导航到非 `*.dsh-access.example`。
- 只接受 hub 的公网 CA 证书；不自签 pinning（host 在 hub 后面）。
- 自动更新必须签名（Authenticode），校验更新包签名与来源；失败回滚上一版。
- 日志脱敏：不记录 ticket、cookie、设备私钥；崩溃报告默认关闭。
- 安装包签名建议 EV 证书，减少 SmartScreen 警告；无签名时明确提示。

## 5. 分阶段

| 阶段 | 内容 | 人日 | 出口 |
|---|---|---|---|
| **W0** | WebView2 + hub 设备码登录 + 票据打开一台 Host + DPAPI 设备密钥 | 3–5 | 真机打开 DSH 页面并能对话 |
| **W1** | 主机列表、多主机 profile、托盘、单实例、深链、代理设置 | 5–8 | 三台主机切换、深链聚焦 |
| **W2** | 通知：订阅 `/fleet/events`（SSE/WSS）、Toast、点击聚焦、审批提醒 | 4–6 | 审批/完成通知可达（应用运行时） |
| **W3** | 打包：MSIX/NSIS、签名、自动更新、安装/卸载/升级 | 4–6 | 签名安装包可覆盖升级 |
| **W4** | 加固：权限、日志、崩溃、ARM64、高 DPI、睡眠唤醒 | 3–5 | 测试矩阵通过 |
| 合计 | | **19–30** | |

依赖：hub 的 Bearer 会话/设备码流程（W0 前）、hub 的 ticket API、Host 的 `__dshat` 消费。

## 6. 测试矩阵

| 维度 | 取值 |
|---|---|
| 系统 | Windows 10 22H2、Windows 11 23H2/24H2、Windows 11 ARM64 |
| WebView2 | Evergreen 最新版 + 系统自带旧版 |
| 网络 | 直连、系统代理、PAC、弱网、断网重连 |
| 显示 | 100%/150%/200% DPI、多显示器、远程桌面 |
| 生命周期 | 睡眠/唤醒、注销/登录、单实例、自动更新中断 |
| 安全 | 无签名安装警告、证书轮换、设备撤销、token 过期 |
| 安装 | 每用户安装、无管理员权限、卸载残留、覆盖升级 |

## 7. 风险

| 风险 | 缓解 |
|---|---|
| WebView2 版本差异导致 DSH 页面异常 | 固定最低版本，W0 在 Win10/11 各测一轮 |
| Tauri/Rust 学习成本 | 壳层薄；必要时退 Electron，架构不变 |
| 无后台推送 | 明示「应用运行中才有通知」；后续评估 WNS/MSIX |
| 代码签名成本与 SmartScreen | 预算 EV 证书；无证书时提供校验和与警告 |
| hub 只有 cookie 会话 | 已补设备码接口（`/fleet/auth/device/*`）；W0 前联调 Bearer 会话 |
| Windows 代理/企业网络 | 跟随系统代理，提供手动覆盖 |
