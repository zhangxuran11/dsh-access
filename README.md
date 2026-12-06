# dsh-access

面向 DeepSeek Harness（dsh）的**远程接入方案**：多台 DSH 通过连接插件注册到公网 hub，客户端登录账号后管理并连接自己名下的所有 DSH。

- 状态：**M0 进行中**——方案文档 v0.7、契约 v1 草案、部署计划已落；connector 骨架已可装可卸（默认关闭、无业务逻辑）
- 决策：D0–D10 已于 2026-11-28 落记录（见 [实施计划 §6](docs/实施计划.md)）
- 客户端：**Windows（Tauri 2 + WebView2）先行**；鸿蒙后置，复用 PC 端验证过的契约与页面逻辑；hub 与协议不绑定客户端，后续可接 Web
- 宿主基线：DeepSeek Harness `0.2.2-rc.5`（文档核对于 2026-11-28）
- 公网服务：**Ubuntu 24.04 LTS**（部署计划见 [deploy/ubuntu.md](deploy/ubuntu.md)）

## 五个仓库

| 仓库 | 角色 | 状态 |
|---|---|---|
| **`dsh-access`**（本仓库） | 顶层方案：需求、架构、契约、部署、子模块索引 | 文档阶段 |
| **`dsh-access-connector`** | DSH 连接插件：客户端监听、配对、设备凭证、出站连接 hub | **发布镜像**（subtree 生成，源在 `connector/`） |
| **`dsh-access-hub`** | 公网服务端：账号、主机目录、票据、edge 路由、推送适配 | 规划中，未建远程 |
| **`dsh-access-harmony`** | 鸿蒙 App：登录、主机列表、ArkWeb 壳、原生审批卡、Push Kit | 规划中，未建远程 |
| **`dsh-access-windows`** | Windows 客户端：Tauri 2 + WebView2、托盘/通知、DPAPI、自动更新 | 规划中，未建远程 |

未来加 Web 客户端时新增 `dsh-access-web`，不改顶层名。

## 目录规划

```
dsh-access/
├─ README.md
├─ docs/                       # 方案文档
├─ contracts/                  # 契约单一来源（v1/）
├─ deploy/                     # Ubuntu 部署计划（ubuntu.md）
├─ connector/                  # 源码；由 scripts/release-connector.mjs 发布到镜像仓库
├─ hub/                        # 占位 -> 将来 dsh-access-hub 子模块
└─ clients/
   ├─ harmony/                 # 占位 -> 将来 dsh-access-harmony 子模块
   └─ windows/                 # 占位 -> 将来 dsh-access-windows 子模块
```

`hub/`、`clients/harmony/`、`clients/windows/` 目前只有占位 README；`connector/` 以本仓库为唯一源，用 subtree 发布到 `dsh-access-connector` 镜像仓库（`node scripts/release-connector.mjs`），镜像只读、不接收改动。`hub/` 与两个客户端将来若拆仓，再决定用镜像还是 submodule；详见 [仓库结构](docs/仓库结构.md)。

## 四类组件职责

| 组件 | 做 | 不做 |
|---|---|---|
| **connector** | 客户端监听、配对/设备凭证、LAN 直连、出站连接 hub、审批桥、审计 | 账号、主机目录、公网路由 |
| **hub** | 账号登录、主机注册/目录、设备公钥与票据、edge 按 hostId 路由、推送适配、审计 | 会话内容解析、agent loop、审批策略 |
| **鸿蒙客户端** | 登录、主机列表、ArkWeb 壳、原生审批卡、扫码、Push Kit | 业务 API、Host 鉴权、状态裁决 |
| **Windows 客户端** | 登录、主机列表、WebView2、托盘/Toast、DPAPI、自动更新 | 业务 API、Host 鉴权、审批裁决 |

## 架构一句话

客户端不直连 DSH，也不复用 DSH 主监听的会话 cookie：**每台 DSH 由 connector 与 hub 维持一条出站连接，hub 按 `hostId` 路由**；客户端只认账号与主机列表。LAN 同网段仍优先直连，异网走 hub。详见 [fleet 网关](docs/fleet网关.md)。

## 职责边界（方案层）

| 做 | 不做 |
|---|---|
| 多设备账号入口：登录、主机列表、按 hostId 路由 | 商业转售的多租户 SaaS（计费、客服） |
| 设备凭证、票据、撤销与审计 | agent loop、工具语义、审批策略 |
| 鸿蒙 + Windows 客户端先行；协议预留 Web | 客户端 UI 由客户端仓库负责 |
| 公网入口 provider（隧道 / frps / fleet 网关） | 公网端口映射自动化（UPnP/NAT-PMP）、TURN/P2P |

## 文档地图

```
docs/
├─ 仓库结构.md    # 五仓库职责、submodule、版本与契约归属
├─ 需求背景.md    # 为什么做、场景、验收标准（A1–A6）
├─ 实施计划.md    # 架构、M0–M7、D0–D10、S1–S10 / S12–S16、估算
├─ 接口契约.md    # 客户端面/所有者面、设备 token/cookie、事件、审批时序
├─ 鸿蒙适配.md    # 证书、Push Kit、后台、扫码、分发
├─ windows客户端.md # Tauri/WebView2、登录、通知、签名、W0–W4
└─ fleet网关.md   # 多设备账号与多路复用 edge（C 方案）
```

部署物料：[deploy/ubuntu.md](deploy/ubuntu.md)（Ubuntu 24.04 + Caddy + Postgres + systemd）。

## 契约

```
contracts/v1/
├─ README.md        # 边界、版本、待定
├─ mux.md           # hub ↔ host agent：帧、流控、WS 隧道
└─ hub-api.yaml     # 控制面：账号、主机、设备、票据、推送、审计
```

客户端 ↔ Host 的入口契约仍在 [docs/接口契约.md](docs/接口契约.md)；稳定后一并迁入 `contracts/v1/`。

## 必须先验证的前提

1. **独立监听能复用页面与 `/api`**（S1）：M1 走代理、M2 走共享通道 + 设备 Peer；不通过则回退两档。
2. **鸿蒙 ArkWeb 能接受自签证书并校验指纹**（S2）：壳内 pinning；浏览器形态需手动装 CA。
3. **审批只能在 owner 会话里答，或由插件在 Host 侧代答**（F5）：完整模式 GUI 审批 / 受限模式原生卡 + answerer。
4. **fleet 的 mux 与子域路由可行**（S12/S13）：自建帧 vs yamux、WS 升级、通配证书；不通过则 C 不进入 F1。
5. **Windows 客户端能低成本跑通**（W0）：WebView2 + 设备码登录 + DPAPI + 票据打开一台 Host；不通则退 Electron 或先只做浏览器。

## 待决策（详见 [实施计划 §6](docs/实施计划.md)）

| # | 决策 | 建议默认 |
|---|---|---|
| D0 | 接入入口的会话装配 | 独立监听：M1 代理（完整）、M2 共享通道（受限） |
| D1 | 与 `dsh-remote-web` 的关系 | 先共存、本项目入口默认关闭 |
| D2 | 隧道默认实现 | cloudflared 适配 + 其余给模板 |
| D3 | 证书策略 | 自签 + 指纹 pinning，本地 CA 作为进阶 |
| D4 | 设备权限模型 | 两档（只读 / 会话读写+审批） |
| D5 | 宿主范围 | 先 `dsh web`，桌面端 M3 |
| D6 | 推送通道 | Push Kit（鸿蒙）；其它客户端后续适配 |
| D7 | 分发方式 | 自用 Debug 签名侧载，对外走内测 |
| D8 | 客户端形态 | ArkWeb 壳 + 原生审批卡 |
| D9 | 公网/多设备入口形态 | C 自研 fleet 网关（M6 独立项目）；frps 仅作退路 |
| D10 | Windows 客户端技术栈 | Tauri 2 + WebView2；不接受 Rust 则退 Electron |

## 当前落点

- **文档**：方案 v0.7、契约 v1 草案、Ubuntu 部署计划、四仓库结构已齐。
- **决策**：D0–D14 已落记录；D11 定「Windows 先行、鸿蒙后置」，D12 定「v1 设备=全权，两档权限延后」，D14 定「MIT 协议、集体署名」。
- **骨架**：`connector/` 可安装、可卸载；M1 已落地自签证书、独立 HTTPS 监听、一次性码配对、代理（含 WS upgrade）与即时撤销，隔离冒烟 10/10。
- **链路（M6 最小版）**：`PC 客户端 → hub:8787 → 隧道:8788 → connector → 本地 dsh web` 已打通。HTTP 全链 8/8（页面 41KB、`/api` 200、1MB 静态资源）；WebSocket `/api/remote.mux` 经隧道返回 **101** 并保持连接（`Sec-WebSocket-Accept` 校验通过）。hub 21 条测试、connector 25 条测试全绿。
- **PC 客户端**：`clients/windows/` 提供 Edge WebView2 应用窗口启动器（本机无 Rust/.NET，Tauri 后置）。`--check` 自检通过；**真实窗口已验证**（用户桌面实测：登录、主机列表显示在线 host、打开主机后 dsh web 界面正常）。
- **审批闭环已验证**：真实桌面实测——客户端窗口里发起写工作区外的操作，审批卡片经 `/api/remote.mux` WS 送达并点击通过，结果回到 Host。
- **生产化缺口**：插件自动连 hub 的配置持久化与面板、agent token 签发流程、TLS 与部署、多账号与设备分档（D12 延后项）、目录选择器的远程兜底。\n- **未开始**：M0-2 契约定稿与互认、M7 Windows 客户端工程化；远程仓库与 submodule 接入待托管侧。

## 参考

- 需求背景：[docs/需求背景.md](docs/需求背景.md)
- 实施计划：[docs/实施计划.md](docs/实施计划.md)
- 接口契约：[docs/接口契约.md](docs/接口契约.md)
- 鸿蒙适配：[docs/鸿蒙适配.md](docs/鸿蒙适配.md)
- Windows 客户端：[docs/windows客户端.md](docs/windows客户端.md)
- fleet 网关：[docs/fleet网关.md](docs/fleet网关.md)
- Ubuntu 部署：[deploy/ubuntu.md](deploy/ubuntu.md)
- 仓库结构：[docs/仓库结构.md](docs/仓库结构.md)
- DSH 插件与 bundle 规范：`@deepseek-ai/dsh-agent-preset` 的 `dsh-doc` 技能
- DSH Web 服务器契约：`dsh docs/subsystems/web-server.md`（`ctx.connection` / `ctx.webServer`）
- DSH 审批契约：`dsh docs/subsystems/approval.md`
- DSH 非 owner Peer 授权：`@deepseek-ai/dsh-api-remote-access` README
- DSH 浏览器认证与 cookie：`@deepseek-ai/dsh-client-connection` README

## 协议

**MIT**，版权署名 `dsh-access contributors`（D14，2026-12-07）。全文见 [LICENSE](LICENSE)。

`connector/` 用 subtree 发布到独立镜像仓库，根目录的 LICENSE 不会跟过去，所以 `connector/` 里另放了一份 [connector/LICENSE](connector/LICENSE)（内容相同）；`hub/` 与两个客户端将来拆仓时，把根 `LICENSE` 一并复制到新仓库即可。

选了 MIT 就意味着别人可以自由商用、闭源分发、甚至拿 hub 开收费服务。要改协议只能在收第一个外部 PR 之前改——之后需要所有贡献者同意，见 [开源协议对比.md](docs/开源协议对比.md) §5.2。
