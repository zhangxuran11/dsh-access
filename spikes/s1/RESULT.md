# S1 — 第二个监听能否复用主监听（路径 A 反向代理 / 路径 B 共享通道）

日期：2026-11-28 · DSH 0.2.2-rc.5（安装版） · 执行者：s1-spike

## 结论摘要

| 路径 | 判定 | 一句话 |
|---|---|---|
| A 反向代理（57410 → `ctx.webServer.getOrigin()`） | **可行** | 页面、静态资源、`/api`、WebSocket upgrade 全部可透明复用；唯一硬前提是转发时**保留浏览器侧 Host**，且远程 authority 必须进 Connection 的 `trustedHosts`（`dsh web --trusted-host`）。 |
| B 共享通道（57411，非 owner Peer） | **部分可行** | 页面渲染、静态资源、`/api` HTTP 都通；但 `/api` 的 RPC 方法受 `remoteAccess` policy 门控（不注册 policy 时 `no-allow`），exact Fetch route 对所有非 owner 恒 403（设计使然），且**没有共享 upgrade 通道，WebSocket 不能复用**（实测 426）。 |

对 M1：连接器若要求"页面 + `/api` + WS 全复用"，**只有路径 A 能在插件内独立完成**；路径 B 只能在进程内复用 HTTP 语义，WS 仍需把 upgrade 代理到主监听（即 A 的做法）或另建协议通道。

## 隔离与复现

- 仅使用 `E:\projects\dsh-access\spikes\s1\` 与 `$env:DSH_HOME='E:\projects\dsh-access\.tmp\dsh-home-spike'`；未触碰 `~\.dsh\profiles\desktop`，未使用 `plugin_manager`，未改仓库既有文件。
- profile：`dsh --profile s1spike --from-default-profile web --dump-config`（模板 = `@deepseek-ai/dsh-base` + `@deepseek-ai/dsh-web-app`）。
- 安装：`dsh plugin --profile s1spike add E:\projects\dsh-access\spikes\s1\bundle` **一次成功**（pnpm 本地 link，无需离线降级；profile 的 `dsh.profile.bundles` 追加 `dsh-s1-spike`，`--dump-config` 可见 `# == dsh-s1-spike` 层）。
- 主监听：`dsh --profile s1spike --port 57419 --no-open --trusted-host 192.168.1.50:57410`（后台任务，收尾已 kill）。
- 插件内第二监听：A = `127.0.0.1:57410`，B = `127.0.0.1:57411`；均为 `node:http`。
- bundle：`spikes/s1/bundle/{package.json,cordis.patch.yml,index.js}`；测试脚本 `spikes/s1/ws-test.mjs`；运行态句柄 `spikes/s1/runtime.json`（含一次性 launch token URL，仅本次 spike 用）。

## 路径 A — 反向代理

实现（`bundle/index.js`）：`node:http` server 收请求 → `http.request` 到 `ctx.webServer.getOrigin()`；**原样转发请求头（含 Host）**；`upgrade` 事件单独建上游连接，把上游 101 的状态行与 headers 原样写回客户端，然后双向 pipe。等价于 [public-deployments.md](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\docs\user\guide\public-deployments.md) 描述的代理职责（本次无 mount 前缀，故无 Path 重写）。

### 证据（HTTP 全经 57410，主监听 57419）

| # | 请求 | 结果 |
|---|---|---|
| A1 | `GET /`（无 token/cookie） | **401**（Connection 的 index 认证生效） |
| A2 | `GET /?token=…`（`ctx.connection.authenticatedUrl()`） | **303 See Other**，`location: ./`，`set-cookie: dsh-auth-…`（authority=127.0.0.1:57410） |
| A3 | 带 cookie `GET /`（跟随 303） | **200**，41184 B，`text/html; charset=utf-8`，含 `<base href="./">` 与 `assets/index-*.js`（完整 index HTML） |
| A4 | 带 cookie `POST /api/session/list`，body `{"type":"client-request","rpcId":"s1-list-1","method":"session/list","payload":{"args":{"_request":{}}}}` | **200**，`{"ok":true,"value":{"items":[]}}` |
| A5 | 带 cookie `GET /api/session.export` | **400** `missing or invalid sessionId query parameter` —— 证明 `/api` 命中真实路由，**不是 404** |
| A6 | `GET /assets/index-Ciz7DZxv.js` | **200**，1,093,870 B，`text/javascript`（页面资源同样可代理） |
| A7 | 远程 authority 模拟：`Host: 192.168.1.50:57410` + 该 authority 的 cookie，`POST /api/session/list` | **200** `{"ok":true,…}` |
| A8 | 同上 `Host: 192.168.1.50:57410` + cookie `GET /` | **200**，41184 B |

远程 authority 的 A/B 对比（同一代理、只改 `--trusted-host`）：

- 未配置时：`Host: 192.168.1.50:57410` 打 `POST /api/session/list` → **403 forbidden**（[api-request-trust.ts](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\api-request-trust.ts) 的 Host fence；loopback/bind IP 之外必须显式信任）。
- 加 `--trusted-host 192.168.1.50:57410` 重启后 → **200**（A7/A8），WS 同 Host 也 101（A10）。

### WebSocket（`/api/remote.mux`，手写 upgrade，见 `ws-test.mjs`）

- A9 本地 Host：token 交换 **303** → 拿到 cookie → upgrade 返回 **`HTTP/1.1 101 Switching Protocols`**，含 `Sec-WebSocket-Accept`。
- A10 远程 Host `192.168.1.50:57410`：**101**（Cookie 的 authority 与 Host 一致，`--trusted-host` 已配置）。
- 插件日志：`[s1] A upgrade established /api/remote.mux 101`（两次）。

### 注意 / 限制

1. **必须保留浏览器 Host**。改成上游地址会改变 cookie authority 与 Host fence 的判定；[public-deployments.md](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\docs\user\guide\public-deployments.md) 也是这么要求的。
2. **远程 authority 必须被信任**，且这是 Connection 行加载时固定的 `trustedHosts`，插件运行中不能追加。连接器 bundle 若自己起代理，需要在自己的 bundle 层覆盖 `connection` 行（后层胜出），把设备 authority 与 `ctx.webStartup.trustedHosts` 合并；CLI `--trusted-host` 实测有效。
3. 本次 A 监听绑 `127.0.0.1`，"远程设备"仅用 Host 头模拟（本机 LAN IP 是 192.168.1.9，未真正跨机）。真实跨机还要把第二监听绑到某张具体网卡地址（webserver 配置拒绝 `0.0.0.0`），并处理防火墙；属 M1 部署项。
4. 未验 TLS（S6）、mount 前缀（`/ui/` 的 Path/cookie 重写）、以及 HMR 等其它 WS 子路径；代理是通用 upgrade 转发，预期同样可用但未单测。

## 路径 B — 共享通道

实现（`bundle/index.js`）：

```js
const peer = ctx.connection.createPeer({ principal: { kind: 'device', deviceId: 'remote-device-1' }, interactions: 'none' })
const shared = ctx.connection.createSharedFetchHandler('/api')
// /api*  → shared.fetch(toFetchRequest(req), peer)   （按 http-bridge.ts 的 buffered 方式构造 Request）
// /     → ctx.webServer.renderIndex(rawIndexHtml, peer)
// 其它  → ctx.webServer.readResource(new Request(url), peer)   （静态 dist）
```

`self` 侧没有任何 cookie / token 校验：B 监听假设"设备身份已由连接器认证"，身份只体现为 `createPeer` 的 principal。

### 证据（全部打 57411）

| # | 请求 | 结果 |
|---|---|---|
| B1 | `GET /`（device peer） | **200**，41238 B，index 渲染成功；注入行 `__DSH_REMOTE_ACCESS__"] = {"type":"baseline","owner":false,"grants":[{"resource":{"kind":"global"},"actions":["session/list"]}]}` |
| B2 | `POST /api/session/list`（device + 已注册 policy） | **200**，`{"ok":true,"value":{"items":[]}}` |
| B3 | `POST /s1/no-policy/api/session/list`（`device-guest`，无 policy） | **200**，`{"ok":false,"error":{"code":"remote-access/denied","message":"remote access: session/list: access denied (no-allow)","details":{"action":"session/list","reason":"no-allow"}}}` |
| B4 | `GET /api/session.export`（exact Fetch route） | **403 forbidden** |
| B5 | `GET /api/does.not.exist`（未认领） | **404 not found** |
| B6 | `GET /assets/index-Ciz7DZxv.js`（`ctx.webServer.readResource`） | **200**，1,093,870 B，`text/javascript` |
| B7 | `GET /api/remote.mux` + `Upgrade: websocket` | **426 Upgrade Required**（本插件显式拒绝：共享 Fetch 通道没有 upgrade 入口） |

插件日志（同一次运行）：

```
[s1] B policy registered kind=device actions session/list
[s1] B peer 74bc349e-… {"kind":"device","deviceId":"remote-device-1"} interactions none
[s1] B guest peer aa504a76-… {"kind":"device-guest","deviceId":"remote-device-guest"}
[s1] B index / raw 1009 rendered 41238 remoteAccess true
[s1] B /api POST /api/session/list -> 200
[s1] B /api(no-policy) POST /api/session/list -> 200
[s1] B /api GET /api/session.export -> 403
[s1] B /api GET /api/does.not.exist -> 404
[s1] B readResource GET /assets/index-Ciz7DZxv.js -> 200
[s1] B upgrade refused /api/remote.mux
```

### 对"桥接本身是否跑通"与"policy 后是否可用"的回答

1. **桥接本身是通的**：请求确实进了 `createSharedFetchHandler` → `connection/request` waterfall → Typert Gateway。证据是 B3 返回的是网关信封（`server-response` + `remote-access/denied` + `no-allow`），不是 404/500；B4 的 403 来自 [rpc-host.ts:215-222](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L215-L222) 的 exact-route 非 owner 拦截；B5 才是真正的"路径不存在"。**500 从未出现。**
2. **注册 policy 后从拒绝变为可用**：`ctx.get('remoteAccess').registerPolicy('device', { bindings: () => [{ role: { name, resource: 'global', actions: ['session/list'] }, resource: { kind: 'global' } }] })` 后，同一个 `session/list` 由 `no-allow` 变为 `ok:true`（B2 vs B3），index 注入的 baseline 也从空 grants 变为该 global 授权（B1）。policy 的 `bindings()` 每次决策都会重读（日志可见 `B policy bindings()`）。
3. **两个设计级阻塞**（不是桥接 bug）：
   - **exact Fetch route 恒 403**：`createSharedFetchHandler` 在匹配 exact route 时先判 `peer.principal.kind !== 'owner'` → 403，且注释说明"exact routes bypass Gateway access checks"（[rpc-host.ts:219-222](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L219-L222)，[remote-access README 已知限制](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md) 亦明说）。实测 `session.export`（4000 行文件下载类路由）在注册 policy 后仍为 **403**。连接器若要支持下载/上传类路由，必须要么把这些能力改成 Remote 方法，要么在路径 A 上让设备携带 owner 级凭证。
   - **WS 无法复用**：`/api/remote.mux` 的 upgrade 由 api-gateway 在**主监听**上 `registerUpgrade` 注册（[api-gateway/src/index.ts:273-310](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L273-L310)），一个 path 只有一个协议所有者（重复注册抛错）。共享 Fetch handler 只有 `fetch`/`requestBodyMode`，没有 upgrade 形态，实测 B 只能 426。要在 B 里支持 WS，必须把 upgrade 代理到主监听（回到 A 的做法）或让插件自己实现 WS 协议（等于另建通道）。
4. 静态资源可用 `ctx.webServer.readResource(request, peer)` 在进程内取（B6 200），因此路径 B 的页面加载是完整的；但这些资源读取**不经过** `connection/request` 与浏览器认证，连接器必须自己保证"只有已认证设备"才能访问 B 监听（本次 spike 是裸监听，无认证）。

## 阻塞点清单

| 阻塞 | 影响路径 | 性质 | 现状 |
|---|---|---|---|
| Connection `trustedHosts` 只接受加载期配置，运行中不可追加 | A（B 若复用主监听鉴权亦然） | 配置/装配 | 由连接器 bundle 覆盖 `connection` 行，或要求用户 `--trusted-host`；已实测 CLI 有效 |
| 第二监听需绑具体网卡地址，且 TLS 未验 | A | 部署/S6 | 本次仅 loopback + Host 头模拟 |
| exact Fetch route 对非 owner 恒 403 | B | 上游设计 | 无解，除非不走 exact route 或给设备 owner 级凭证 |
| 共享通道没有 upgrade | B | 上游 API 形状 | 只能代理 upgrade（=A）或自建 WS |
| `createPeer` 的 principal kind 语义由连接器定义；不注册 policy 就 `no-allow` | B | 设计（S3） | 已实测注册 policy 后放行 |

## 对 M1/M2 的结论

- **M1 推荐路径 A 作为"远程设备复用页面与 `/api`"的主方案**：一个 `node:http` 代理 + 保留 Host + 转发 upgrade 即可，实测页面（200）、`/api`（200）、WS（101）全通；无需在插件里复制认证或 RPC 逻辑，也不会与上游的安全边界打架。
- 路径 A 的两个必做项：(1) 连接器 bundle 层把设备 authority 合入 `connection.trustedHosts`（`ctx.webStartup.trustedHosts` 之后追加）；(2) 第二监听绑定设备可达的具体网卡地址，TLS 归 S6。
- 路径 B **适合"进程内复用 HTTP 语义"**（页面渲染、静态资源、RPC），且 `remoteAccess.registerPolicy` 能让非 owner 设备拿到具体方法；但 **WS 必须另行处理**，exact route 类能力（文件下载/上传、插件详情文件等）对非 owner 永久 403 —— 若产品需要这些，M2 必须明确"设备 = owner 级凭证"还是"裁剪能力集"。
- M2 若坚持非 owner 设备：需要自建 principal kind + policy（可参考 `share-viewer` 形状），并接受 exact route 不可用；WS 走 A 的 upgrade 代理或自建协议。

## 未验 / 留给后续

- TLS（S6）：证书监听、cookie `Secure`、HTTPS 代理下的 Host/Origin 归一。
- 真实跨机：第二监听绑 LAN 地址、防火墙、跨机 WS 长连接/心跳。
- mount 前缀（`/ui/`）：代理需改写 cookie `Path`，index 的 `<base href>` 行为需重测。
- `/connect` API 设备凭证（API Cookie + owner principal + `interactions`）与"连接器自建认证"的取舍；多设备并发、Peer 生命周期与 `dispose()`。
- `/api` 的 streaming 上传路由（`session/uploadFileBinary`）、大响应/Range、gzip 交互未单测（本次 buffered 桥接）。
- HMR 等其它 WebSocket 子路径未单测（代理是通用 upgrade 转发，预期可用）。

## 证据文件

- `spikes/s1/runtime.json` — 主/副监听端口、index.html 实际路径、token URL
- `spikes/s1/ws-evidence.json` — 三次 upgrade 结果（A 本地 101、A 远程 101、B 426）
- `spikes/s1/a-index.html` / `b-index.html` — 两条路径渲染出的完整 index（B 含 `__DSH_REMOTE_ACCESS__` 非 owner baseline）
- `spikes/s1/a-api-session-list.json`、`a-remote-api.json`、`b-api-session-list.json`、`b-api-no-policy.json`、`b-api-export.txt`、`b-api-unclaimed.txt`、`a-api-export.txt`
- `spikes/s1/request-session-list.json`、`remote-cookie.txt`、`a-cookies.txt`
- `spikes/s1/dump-config.yml` — 隔离 profile 的合成配置（含本 bundle 层）
- 源码依据：`web-server.md`（`ctx.webServer` / `ctx.connection` 全量签名）、`dsh-client-connection/src/index.ts:141-165`（`/api` 路由 = `admit` + `bridge`）、`src/rpc-host.ts:207-232`（共享 Fetch 的 exact-route 403）、`src/http-bridge.ts:82-96`（Request 构造）、`dsh-host-frontend-static/src/index.ts:106-165`（index 认证/renderIndex/fallback）、`dsh-api-gateway/src/index.ts:249-310`（interceptor 与 upgrade 注册）。
