# fleet 网关：自研多路复用（设计草案）

> 决策：D9 = **C 自研多路复用网关**（2026-11-23）。账号服务托管方式**未定**。
> 定位：独立服务（edge）+ Host 插件 fleet 模式 + 客户端账号页；不是 frp 加一层账号。
> 协议：[../contracts/v1/mux.md](../contracts/v1/mux.md) · 控制面 API：[../contracts/v1/hub-api.yaml](../contracts/v1/hub-api.yaml) · 部署：[../deploy/ubuntu.md](../deploy/ubuntu.md)
> 现状：设计阶段，未实现；协议细节以 F0 spike 结论为准。

## 1. 为什么不是 frp

frp 的模型是「一个 vhost/端口对应一个 Host」，账号层只能做地址簿。C 的目标是：

- 每台 DSH 只维持**一条出站连接**到 edge；
- edge 按 `hostId` 路由，**不按端口、不按 IP**；
- 客户端登录账号 → 主机列表 → 选任意一台，地址对用户不可见；
- 新增一台 DSH 只是多一条连接，不需要 DNS/端口/证书改动。

这要求 edge **能主动打开到 Host 的流**，而 HTTP/2 的客户端不能反向开流，所以需要一条对称多路复用协议（或自建帧协议）。这正是 frp 用 yamux 做的事，但要按我们的鉴权与路由重写。

## 2. 组件

| 组件 | 位置 | 职责 |
|---|---|---|
| **edge** | 公网 VPS | 账号 API、主机/设备注册、票据签发、TLS（通配证书）、按 `hostId` 路由、WS 升级转发、推送代理、审计、限流 |
| **host agent** | 插件进程内（fleet 模式） | 出站 WSS、注册/心跳、多路复用、把流接到本地客户端监听、校验设备票据、上报事件 |
| **client** | 鸿蒙 / Windows | 账号登录、设备密钥（HUKS/DPAPI）、主机列表、取票据、打开对应子域、接收推送 |
| **account** | edge 内 | 账号、设备、主机、授权、Push token、审计（可单租户起步，表结构按多租户设计） |

数据面只搬运字节，不解析 DSH 业务；控制面只做身份与目录，不存会话内容。

## 3. 数据面协议（草案）

### 3.1 连接

- Host agent 启动后向 `wss://edge.example.com/agent` 发起 **一条** WSS，携带 agent token；edge 校验后绑定 `hostId`。
- 断线指数退避重连；重连后 edge 关闭旧连接上的所有流。
- 心跳：edge 25s ping，60s 无 pong 判死。

### 3.2 帧

二进制帧，最小头 9 字节：

```
1B type | 4B streamId | 4B length | payload
```

| type | 方向 | 含义 |
|---|---|---|
| `OPEN` | edge → host | 新流；payload 为 JSON `{method, host, path, headers, hasBody}` |
| `OPEN_OK` | host → edge | 接受；payload 为状态行/headers |
| `DATA` | 双向 | 流字节；受窗口控制 |
| `WINDOW` | 双向 | 增加信用（避免一方无限读） |
| `END` | 双向 | 半关闭（请求体结束/响应体结束） |
| `CLOSE` | 双向 | 重置/取消，带错误码 |
| `PING/PONG` | 双向 | 连接级心跳 |

- 每流窗口默认 256 KiB，`WINDOW` 每次补 64 KiB；超过窗口暂停读，避免一个大文件拖垮整条连接。
- 流上限：每 host 默认 256 并发，超出回 503。
- 错误码：`stream/reset`、`host/offline`、`upstream/timeout`、`body/too-large`、`ws/upgrade-failed`。

### 3.3 路由

- 客户端访问 `https://<hostId>.dsh-access.example`；edge 按 SNI/Host 取 `hostId`，找活跃的 agent 连接。
- edge 打开 `OPEN` 流，Host 侧连接到 `127.0.0.1:<clientPort>`（插件自己的客户端监听，**明文 HTTP**，因为 edge 到 Host 已经在 WSS/TLS 内）。
- Host 保留原始 `Host` 与路径；edge 逐跳头处理（去 `Connection`、`Transfer-Encoding` 等），`Upgrade`/`Connection` 用于 WS 时原样透传。
- 响应回程：`OPEN_OK` + `DATA` + `END`；WS 升级用 101 + 双向 `DATA`。
- Cookie：Host 在 HTTP 下签发的 cookie 不带 `Secure`；edge 在 HTTPS 回程补 `Secure`（若应用不需要 Path 前缀则不改 Path）。
- **edge 不做客户端认证**：只路由与限流；票据 `?__dshat=` 由 Host 消费、验签、种自己的设备 cookie，后续请求靠该 cookie。
- 机器可读细节见 [mux.md](../contracts/v1/mux.md) §4.2。

### 3.4 备选传输（F0 决定）

| 方案 | 优点 | 风险 |
|---|---|---|
| 自建 WSS 帧（本草案） | 无新依赖、可控、易调试 | 背压/半关闭/WS 透传要自己写对 |
| yamux（JS 实现） | 成熟流控、对标 frp | 依赖维护/许可/ESM 兼容需核实 |
| HTTP/2 双工 | Node 内建 | edge 不能主动开流，需额外信令 |
| QUIC/WebTransport | 多流、低延迟 | Node 与 ArkWeb 支持不确定 |

**默认自建 WSS 帧**，并用一个 spike 对比 yamux；只有自建方案在 F2 出现不可控 bug 时才换。

## 4. 控制面 API（草案）

所有路径在 `https://app.dsh-access.example/fleet/*`，账号会话 cookie + CSRF；agent 用 `Authorization: Bearer <agentToken>`。完整定义见 [hub-api.yaml](../contracts/v1/hub-api.yaml)。

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/fleet/auth/login/start` | 开始 passkey / OTP 登录 |
| `POST` | `/fleet/auth/login/finish` | 完成登录，种会话 cookie |
| `POST` | `/fleet/auth/device/start` | 原生客户端设备码登录开始 |
| `POST` | `/fleet/auth/device/token` | 轮询换 Bearer 会话 |
| `GET` | `/fleet/hosts` | 名下主机：`[{hostId, name, online, version, lastSeenAt}]` |
| `POST` | `/fleet/hosts/enroll` | 生成一次性注册码（Web 控制台） |
| `POST` | `/fleet/agent/register` | Host agent 用注册码换 `hostId` + agent token |
| `GET` | `/fleet/hosts/:id/ticket?deviceId=` | 签发 5 分钟单次票据，返回 `url` |
| `POST` | `/fleet/devices` | 设备公钥 + clientKind + 平台 + Push token |
| `GET` | `/fleet/events` | 客户端事件流（SSE）：审批/完成/错误/在线状态 |
| `POST` | `/fleet/hosts/:id/events` | Host 上报事件元数据（审批/完成/错误），hub 转推送 |
| `POST` | `/fleet/push/test` | 自检 |
| `GET` | `/fleet/audit` | 登录、注册、连接、撤销 |
| `DELETE` | `/fleet/hosts/:id` | 移除主机（断连 + 吊销 agent token） |

票据（Ed25519）字段：`{iss, aud: hostId, sub: deviceId, devicePubKey, caps, iat, exp (≤5m), nonce}`。Host 用 hub 公钥验签、单次消费 nonce，然后种设备 cookie。**票据是短时 magic link**：安全性靠 TLS + 单次 + 5 分钟，设备私钥不参与验签；要更强保证时再加 challenge-response。

## 5. 信任模型

### 5.1 首次使用

1. 客户端登录账号 → 注册设备公钥（鸿蒙 HUKS / Windows DPAPI 生成，私钥不出设备）。
2. 客户端选中某台 Host → hub 签发票据（`url` 带 `?__dshat=`）。
3. Host 校验票据签名，但**首次**看到该 `devicePubKey` 时要求 owner 在桌面确认（面板弹窗/一次性码）。
4. Host 记录 `{deviceId, devicePubKey, caps}`；之后同一设备访问任意已授权 Host 免确认。

> 不做「账号直接授权全部 Host」：那等于 edge 能替每台 Host 开门。首次确认把最终授权留在 Host。

### 5.2 撤销

- 客户端侧/账号侧移除设备 → hub 拒发票据；Host 侧记录删除 → 立即断该设备的流（≤5s）。
- 移除 Host → edge 断 agent 连接并吊销 token；Host 侧停止出站。
- 账号被盗 → 改密码/吊销设备，不等于每台 Host 立即失守（设备私钥不在 edge）。

### 5.3 edge 能看到什么

v1 方案 edge **终止 TLS**，因此能看到 HTTP 明文（页面、会话内容）。适用自托管（VPS 是你自己的）。若托管方不可信，需要：

- TLS passthrough：edge 只看 SNI，按 `hostId` 把 TCP 转给 Host；Host 自己出证书（ACME DNS-01 或自签 + 壳内 pinning）；
- 或应用层 E2E（自建隧道加密），但 ArkWeb 内无法透明加。

这属于 F4/后续，不在 v1。

## 6. 与现有插件、DSH 的关系

- DSH 本体不变；Host 仍是单 owner。
- 插件新增 `fleet` 模式：出站 agent + 客户端监听（HTTP loopback）+ 设备票据校验 + 事件上报。
- LAN 直连仍是快路径：同网段优先直连，异网走 fleet；`entries` 增加 `gateway`。
- 审批：仍是 `approval/request` 观察者 + answerer；推送改由 edge 转发（多 Host 共享 AGC 凭据不合适）。
- 现有 M1/M2（配对、设备凭证、审批桥）继续用；fleet 票据是**额外**的接入凭证，不是替换。

## 7. 阶段与估算

| 阶段 | 内容 | 人日 |
|---|---|---|
| **F0** | 传输 spike：自建帧 vs yamux；WS 升级、背压、半关闭、重连；通配子域/证书 | 5–7 |
| **F1** | 账号 + 主机注册 + 主机列表 + presence + edge API + DB | 8–12 |
| **F2** | Host agent mux + edge 路由 + HTTP/WS 转发 + 单主机端到端 + LAN 回退 | 12–18 |
| **F3** | 多主机 + 票据/设备公钥 + 首次确认 + 撤销 + 推送代理 | 10–14 |
| **F4** | 限流/审计/监控/备份/TLS passthrough 评估/Ubuntu 24.04 部署 | 8–12 |
| 合计 | | **43–63** |

客户端账号页、主机列表、票证据此另算（鸿蒙约 10–15 人日；Windows 见 [windows客户端.md](windows客户端.md)）。不含 M1–M4 的 Host 侧工作。

## 8. spike

| # | 问题 | 通过标准 |
|---|---|---|
| S12 | 自建帧 vs yamux：并发、背压、WS 升级、大 body、半关闭 | 100 并发 + 1 GB 传输 + WS 长连不崩；内存有界 |
| S13 | 通配证书 + 子域路由 + Host 保留 | 浏览器、ArkWeb 与 Windows WebView2 都能打开 `<hostId>.dsh-access.example`，cookie/WS 正常 |
| S14 | 票据 + 设备公钥 + 首次确认 + 撤销 | 未确认设备被拒；撤销 ≤5s 断流；edge 无设备私钥无法伪造 |
| S15 | 推送代理 | Host 上报 → edge → 鸿蒙 Push Kit，后台可达；token 变化可恢复 |
| S16 | 账号恢复 | passkey + 恢复码流程可走通，账号锁定可解 |

**规则**：S12/S13 不通过，C 方案不进入 F1；S14 不通过，退到「账号只做地址簿 + 每台 Host 配对」。

## 9. 风险

| 风险 | 缓解 |
|---|---|
| 自建 mux 的背压/半关闭写错，导致卡流或内存涨 | S12 压测；窗口 + 流上限；必要时换 yamux |
| edge 成为单点与被攻击面 | 限流、WAF、TLS1.3、审计、最小权限、可选多实例 |
| edge 终止 TLS 看到明文 | v1 限定自托管；F4 评估 passthrough；文档写清 |
| 账号被攻破 ≈ 全机队 | 设备私钥绑定 + Host 首次确认；passkey + 恢复码；异常登录告警 |
| 通配证书/子域自动化 | Caddy/ACME DNS-01；证书到期监控 |
| 多租户后计费/合规 | 单租户起步；多租户另立决策，不默认做 |
| 运维成本 | 一台 VPS + 备份 + 监控；M5 frps 作为无 fleet 的退路 |

## 10. 未决

1. 账号服务托管：自己的 VPS / 第三方（决定 E2E 必要性）。
2. 单租户起步还是直接多租户。
3. 推送：edge 代理（推荐）还是 Host 直连 AGC。
4. E2E：v1 接受 edge 明文，还是先做 passthrough。
5. 账号体系：passkey/OTP 之外是否接第三方 OIDC。
