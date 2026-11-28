# S3 — 非 owner 设备 Peer + 两档权限策略够不够用

日期：2026-11-28 · DSH 0.2.2-rc.5（安装版） · 执行者：s3-spike

本页只回答一件事：**在一个真实的非 owner 设备 Peer 上，`createPeer` + `registerPolicy` 的「资源 + 端点 action」模型能不能表达并真正拦住「只读 / 读写」两档权限；不能表达的部分必须换什么实现。**

结论先行：**权限模型本身够用**（只读档在端点级别是纯读，读写档能真正放开写，撤销在同一个事件循环里即时生效）；**不够用的是传输层和能力面**——流式端点、exact Fetch route、审批应答这三类能力不是"策略没写对"，而是在共享 Fetch 通道上**结构上不可达**，必须换实现方式（见 §7、§8）。

## 1. 结论摘要：能力 × 只读设备

环境同 S1 路径 B：`ctx.connection.createSharedFetchHandler('/api')` + `shared.fetch(request, peer)`，一颗非 owner Peer 的 principal kind 一个 policy。两个 kind 分别承载两档：`device-ro`（只读）、`device-rw`（读写）；另有一个没有 policy 的 `device-guest` 做基线。

| 能力 | 期望（只读设备） | 实测（只读 `device-ro`） | 实测（读写 `device-rw`） |
|---|---|---|---|
| 会话列表 `session/list` | 放行 | **200 ok**，且只含已授权会话（owner 18 行 / ro 4 行） | 200 ok，同样被过滤 |
| 读会话 `session/events` | 放行 | **200 ok**，返回完整事件 | 200 ok |
| 读会话 `session/state` / `session/projections` / `session/wait` | 放行 | **200 ok** | 200 ok |
| 发消息 `session/prompt` | 拒绝 | **`remote-access/denied`**（HTTP 200 + 错误信封，不是 500） | **200 `{accepted:true}`** |
| 新建会话 `session/create`（不带 id） | 拒绝 | **`remote-access/denied`** | **200 `{sessionId}`** |
| 新建会话（客户端自带新 id） | 拒绝 | `remote-access/denied` | **也拒绝**（新 id 没有 binding，见 §4.4） |
| 改标题 `session/rename` | 拒绝 | **`remote-access/denied`** | **200 `{title, seq}`** |
| 设置读 `settings/describe` | 读放行（但见 §4.6 隐私） | **200 ok**，39 758 字符，含全部设置的**当前值** | 200 ok |
| 设置写 `settings/update` / `replace` / `mutate` | 写必须拒绝 | **`remote-access/denied`** | **到达 handler**（`settings/rejected: No configurable plugin entry`） |
| 审批决定 | 拒绝或不可达 | **不可达**：没有 `approval/*` Remote 端点；`$events` 404；`$events/result` 对非 owner 回 `gateway/invocation-unavailable` | 同左 |
| 文件类 exact Fetch route | 恒 403（对照） | **403 `forbidden`**（`/api/session.export`、`/api/file`） | 未单独测（判定只区分 owner/非 owner；owner Peer 同路由 200） |
| 流式端点 `session/follow` / `observe*` / `control` | —（策略允许） | **`gateway/signature-invalid`**：stream 方法必须走 stream carrier | 同左 |
| 无 policy 的 kind（`device-guest`） | 拒绝 | **`remote-access/denied` reason=`no-allow`** | — |

"HTTP 200 + 错误信封"是 Connection/Gateway 的既定形状（[rpc-host.ts:376-393](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L376-L393) 把 `ConnectionRpcResult` 包成 `{type:'server-response', rpcId, result}`），**拒绝不会变成 500**，S1 的结论在方法级权限上也成立。

一条完整拒绝信封（ro × prompt）：

```json
{"type":"server-response","rpcId":"s3-session-prompt-…","result":{"ok":false,"error":{
  "code":"remote-access/denied",
  "message":"remote access: session/prompt: access denied (s3-spike: device-ro (readonly) may not call session/prompt)",
  "details":{"action":"session/prompt","reason":"s3-spike: device-ro (readonly) may not call session/prompt"}}}}
```

一条放行信封（rw × prompt）：

```json
{"type":"server-response","rpcId":"s3-session-prompt-…","result":{"ok":true,"value":{"accepted":true}}}
```

## 2. 环境与复现

- 只使用 `E:\projects\dsh-access\spikes\s3\` 与 `$env:DSH_HOME='E:\projects\dsh-access\.tmp\dsh-home-s3'`；未改 S1 目录、`connector/`、`docs/`、`.gitignore`，未提交 git，未触碰 `~\.dsh\profiles\desktop`。
- profile：`dsh s3spike --from-default-profile web --dump-config`（模板 = base + web-app）→ 落在 `.tmp\dsh-home-s3`；`--dump-config` 结果存 `evidence/dump-config.yml`。
- 安装：`dsh plugin --profile s3spike add spikes\s3\bundle` 一次成功（`dsh-s3-spike` 作为 bundle 层追加）。
- 启动：`dsh --profile s3spike --port 57429 --no-open`（工作目录 `…\.tmp\dsh-home-s3\work`，避免会话落到仓库目录）。插件在 **127.0.0.1:57425** 起共享通道监听；主监听 57429 只用于进程存活。收尾已 kill，无残留监听。
- 驱动：`spikes/s3/probe.mjs`（62 条记录，0 条期望不成立）；服务端另记 `evidence/server-evidence.json`（99 条 `/api` 记录）。
- 源码读取：`spikes/s3/tools/asar-list.mjs`（解析 app.asar 头，列出/抽取成员；rg 无法在 asar 内遍历，故先抽取再 grep）。

请求体统一是 Connection 的 `client-request` 信封（[rpc-host.ts:328-339](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L328-L339)）：

```json
{"type":"client-request","rpcId":"s3-session-events-…","method":"session/events",
 "payload":{"args":{"request":{"address":{"kind":"session","sessionId":"session-fe69…"},"maxMessages":10}}}}
```

## 3. 两档 policy 的实际写法

```js
// 只读档：global 读 + 每条已授权会话上的会话级读
remoteAccess.registerPolicy('device-ro', {
  bindings: (principal) => [
    { role: { name: 'device-ro-global', resource: 'global', actions: READ_GLOBAL }, resource: { kind: 'global' } },
    ...state.sessionIds.map(id => ({
      role: { name: 'device-ro-session', resource: 'session', actions: READ_SESSION },
      resource: { kind: 'session', id },
    })),
  ],
  explain: (request) => `device-ro may not call ${request.action}`,
})
```

读写档是同一条流水线，只是 `actions` 拼上写集合。`bindings()` 每次判定都会被调用（[remote-access/src/index.ts:302-310](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L302-L310)、README 第 38 行），所以"档位"不需要重注册 policy——`registerPolicy` 对同一个 kind 第二次调用会抛错（[index.ts:153-156](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L153-L156)），档位切换只能发生在 `bindings()` 的返回值里。

放行的 `actions` 集合（本次实测的完整两档）：

| 资源 | 只读档 | 读写档额外 |
|---|---|---|
| `global` | `session/list`、`session/search`、`session/control`、`session/modelCatalog`、`session/canOpenWorkspacePath`、`settings/describe` | `session/create`、`settings/update`、`settings/replace`、`settings/mutate`、`settings/openSettingsDocument` |
| `session:<id>` | `session/list`、`session/search`、`session/control`、`session/events`、`session/page`、`session/state`、`session/projections`、`session/observeEvent`、`session/observeProjections`、`session/observeState`、`session/wait`、`session/follow`、`session/attachment` | `session/prompt`、`session/rename`、`session/fork`、`session/updateQueue`、`session/cancel`、`session/selectModel` |

只读档逐条核对过 [session-controller/src/index.ts](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts) 的 `@Remote` 方法：**这个集合里没有任何会改状态的方法**，所以"只读设备"在端点级别是真的只读。唯一例外的语义是 `session/attachment`（见 §4.6）。

## 4. role 粒度：能表达什么，不能表达什么

`role = { name, resource, actions }`，`actions` 是端点级 action（`namespace/method`）。资源种类来自 `TypertResourceMap`；会话域注册了 `session` 种类的默认 resolver，从具名 `sessionId` 参数或第一个对象参数的 `sessionId`/`address` 取身份（[session-controller/src/index.ts:92-107](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L92-L107)）。

### 4.1 能表达：读整个会话、禁止 prompt —— 是

把读 action 列进 `session:<id>` 的 role、不列 `session/prompt`，实测：`session/events`/`state`/`projections`/`wait` 全部 200，`session/prompt`/`rename`/`create` 全部 `remote-access/denied`。同一个进程里 rw 档对同一会话同一方法返回 `{accepted:true}` / `{title,seq}`，所以拒绝来自策略而不是别的原因。

### 4.2 能表达：按会话逐条隔离 —— 是（但 grant 必须由连接器维护）

只给 `sessionA` 建 binding，未授权的 id 进来直接拒绝：

```
ro × session/events(session-never-granted) → remote-access/denied / no-allow
ro × session/events(sessionA)             → 200 ok
```

列表也跟着过滤：owner 看到 18 行，ro 只看到 4 行（本次运行授权的会话），差额里包含设备自己刚创建但未授权的会话。过滤发生在 `list()` 内部按 `session/list` 这个 action 逐项问 `allows()`（[index.ts:281-285](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L281-L285)）。

### 4.3 不能表达：`global` 上的 action 与"会话列表可见性"是两件事，但共用同一个 action 名（静默空列表）

把 `session/list` 从 `session` 角色里去掉、只留在 `global` 角色，调用**仍然 200 ok**，但返回 `{"items":[]}`——一个静默的空列表，不是拒绝：

```json
{"result":{"ok":true,"value":{"items":[]}}}
```

同时 `session/events` 仍然 200。也就是说 `session/list`、`session/search`、`session/control` 这三个 action 必须在 **global 和 session 两处都列**，否则 UI 会显示"没有会话"而不是"没权限"。`session/list` 是本次实测；`search`（[index.ts:295-299](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L295-L299)）与 `control`（[index.ts:630-648](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L630-L648)）走同一套 `allows()` 过滤，是源码同类推断（未单测）。这是本次实测最容易踩的坑：**错误的表现是空数据，不是 403**。

### 4.4 不能表达：带显式 id 的"新建会话"

`session/create` 带 `sessionId` 时，resolver 会把**客户端挑的那个新 id** 解析成 `session` 资源（[index.ts:92-107](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L92-L107)），而 bindings 里不可能预先有它：

| 调用（rw 档） | 结果 |
|---|---|
| `session/create {request:{}}` | 200 `{sessionId}` |
| `session/create {request:{sessionId:"session-s3-fresh-…"}}` | **denied**（该资源无 binding） |
| `session/create {request:{sessionId:<已授权会话>}}` | **denied**（资源有 binding，但 session 角色没列 `session/create`） |
| 把 `session/create` 临时加进 session 角色后重试同一调用 | **200 `{sessionId:"session-dd0d…"}`** ← 证明前一次拒绝来自 session 资源的 action 列表 |

最后一行同时暴露了下一个问题。

### 4.5 不能表达：新建/派生出来的会话不会自动获得授权

上一步设备创建成功，但返回的是**另一个 id**，bindings 里没有它，于是：

```
rw × session/events(刚创建的那个会话) → remote-access/denied / no-allow
rw × session/list                      → 200 ok，但 items 里不含刚创建的会话
```

`session/fork` 同理（fork 的源是 `session:<src>`，产物是新的 `session:<dst>`）。**策略模型没有"创建者自动获得产物授权"的语义**，连接器必须在 `create`/`fork` 返回后动态补 grant 并 `invalidate()`（`bindings()` 每次重读，补 grant 是即时生效的——这条也顺带说明为什么 §5 的撤销能即时）。

### 4.6 不能表达：载荷级/字段级裁剪，以及"读但敏感"的端点

- `session/events` 返回**完整事件 payload**（工具参数、工具结果、审批策略、`sandbox/mode`…），`session/list` 每行带 `cwd`、`workingDirectory` 绝对主机路径（实测 ro 的列表 4 043 字符，含 `E:\projects\dsh-access\.tmp\dsh-home-s3\work`）。README 第 34 行也明说工具参数/结果原样通过。策略只能决定"整条给或不给"。
- `settings/describe` 在只读档放行 → 返回 **39 758 字符**的设置目录**和当前值**（`agent-default-model`、`llm-pi-ai` 重试策略、`session-log-deepseek`…；密钥字段被 `redactSecrets` 去掉）。这是只读但暴露部署配置的端点，产品上未必愿意给设备。
- `session/attachment` 在设计上就是**整个附件存储的读权限**：README 第 42 行明确"在任意一条 Session 资源上授予该 action，就允许调用方用这个 sessionId 读其他 Session 引用或未被引用的图片"。只读档里它是最危险的一个 action。

### 4.7 不能表达：按参数细化（condition 能写，但快照/列表不执行它）

`binding.condition` 能拿到 `args`（README 第 38 行），所以"只允许 prompt 但文本 ≤ N 字"这类规则**在 decide 层写得出来**；但快照与列表过滤调用 `evaluate(..., args=undefined)`（[index.ts:372](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L372)、README 第 83 行"快照与列表过滤的判定不带调用参数"）。结果：UI 会把按钮显示为可用，实际调用被拒——**策略能表达，产品体验不一致**。

### 4.8 不能表达：事件与审批

转发事件是 `event:<name>` 这个另一套 action，且**整条送达或整条不送、从不裁剪 payload**（README 第 46 行）。审批根本不是端点（§7）。

## 5. 撤销时效

做法：`bindings()` 读模块内 `state.modes[kind]`；把 `device-ro` 从 `readonly` 改成 `revoked`（bindings 返回 `[]`）后立刻重放同一个已放行的调用。

| 观测 | 结果 |
|---|---|
| 撤销前 `ro × session/events` | 200 ok |
| 撤销后**第一次**调用 | `remote-access/denied`（reason 里带 `(revoked)`） |
| 撤销 → 拒绝响应的墙钟时间 | **4 ms**（同一轮另一次测到 5 ms；含 HTTP 请求/响应与 JSON 编解码，判定本身在同一个事件循环内完成，没有缓存或延迟窗口） |
| 撤销后 `ro × session/list` | `remote-access/denied`（global 也没了） |
| 撤销后 `snapshotFor(ro)` / index 注入 | `{"type":"baseline","owner":false,"grants":[]}` |
| 恢复 `readonly` 后 | 立刻回到 200 ok |

两条机制层面的补充，对 M2 很重要：

1. **不调用 `invalidate()` 也已经拒绝了**：把 `invalidate` 跳过再撤销，下一次调用仍然 `denied`——因为 `decide()` 每次都重新调用 `bindings()`（[index.ts:199-222](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L199-L222)）。也就是说**撤销是 fail-closed 的，连接器忘了推快照也不会漏权限**。
2. `invalidate()` 影响的是**已经打开的快照 follower**（`follow()` 帧）与"策略失败日志去重"（[index.ts:175-181](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L175-L181)、README 第 57 行"快照只在 invalidate() 与 policy 注册或撤回之后重算"）。`snapshotFor()` 与 index 注入每次都重算，所以页面刷新立刻反映；**但已经打开的页面要靠 mux 上的 `remoteAccess/follow` 流推 `remove` 帧**——而那条流在共享 Fetch 通道上根本开不出来（§6/§7），这是撤销"UI 侧"真正的短板。

## 6. UI 契约：`__DSH_REMOTE_ACCESS__` 与 `snapshotFor`

index 注入行（实测，非 owner）：

```js
globalThis["__DSH_REMOTE_ACCESS__"] = {"type":"baseline","owner":false,"grants":[
  {"resource":{"kind":"global"},"actions":["session/canOpenWorkspacePath","session/control","session/list","session/modelCatalog","session/search","settings/describe"]},
  {"resource":{"kind":"session","id":"session-fe69…"},"actions":["session/attachment","session/control","session/events","session/follow","session/list","session/observeEvent","session/observeProjections","session/observeState","session/page","session/projections","session/search","session/state","session/wait"]}
]}
```

其余三档的实测形状：

| Peer | 注入值 |
|---|---|
| 只读设备 | `{type:'baseline', owner:false, grants:[global 读, 每条授权会话的读 action]}` |
| 读写设备 | 同上，global 多 `session/create`+`settings/{update,replace,mutate,openSettingsDocument}`，session 多 `session/{prompt,rename,fork,updateQueue,cancel,selectModel}` |
| 无 policy（guest） | `{type:'baseline', owner:false, grants:[]}` |
| owner | `{type:'baseline', owner:true}`（没有 grants 键，符合 README 第 35 行） |
| 撤销后 | `{type:'baseline', owner:false, grants:[]}` |

`snapshotFor(principal)` 由 [index.ts:253-257](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L253-L257) 生成，内容来自 `grantsFor()`（[index.ts:355-376](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L355-L376)）：每条 binding 一个 grant，actions 是"在该资源上不带参数 `decide()` 会放行的端点 action"，已排序去重。

**形状够不够灰掉写按钮？够。** 前端语义（README 第 68 行）：`useSessionAccess(sessionId, action)` = 该 `session:<id>` grant 的 `actions` 是否含 `action`，**不回退 global**；`useRemoteAccess(action)` = `global` grant。所以：

- 只读设备：`useSessionAccess(id,'session/prompt')` = false → 输入框/发送钮灰；`'session/rename'`/`'session/updateQueue'`/`'session/cancel'` 同样 false；`useRemoteAccess('session/create')` = false → "新建会话"入口隐藏。**数据形状完全够用，不需要额外字段。**
- 只读设备的**读** UI 也依赖这张表：`'session/events'`/`'session/state'`/`'session/projections'`/`'session/follow'` 必须在 session grant 里，否则（因为不回退 global）读按钮同样会被灰掉。所以 §4.3 的"两处都要列"不只是列表过滤，也是 UI 契约。

两个数据形状层面的欠缺（不影响结论，供 D4 参考）：

1. 快照里**没有拒绝原因**。`explain()` 只进 `remote-access/denied` 的 `details.reason`，不进 grant。UI 只能说"不可以"，说不出"因为你是只读设备"。要展示原因得自己另存一份策略说明。
2. 快照只覆盖**端点 action**，不表达"这个设备能不能收某类事件"（`event:` 不进快照，README 第 57 行），也不表达资源之外的限制（时间、来源设备）。UI 若要做更细的禁用态，得自己扩展。

## 7. 三个"不可达"的能力（不是策略问题）

### 7.1 审批决定：不可达，且应答者只能是 owner Peer

- **没有 `approval/*` Remote 端点**。审批是 `approval/request` waterfall 事件，由 Host 侧插件注册监听器（[dsh-user-approval/README.zh.md:32](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-user-approval\README.zh.md#L32)：应答者是 `approval/request` waterfall 监听器；第 167 行：没有内置应答者，缺失时 `unavailable` 并拒绝关闭）。所以"审批决定"这件事在资源+action 模型里**根本没有可授权的对象**。
- 唯一的人工应答通道是 `$events` / `$events/result`：
  - `$events` 是**流**，只有 mux WebSocket 能开（Gateway 在 `openWireStream` 特判，[gateway/src/index.ts:534-539](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L534-L539)）。它**不被 unary 共享通道认领**（`claimsEndpoint` 只认 `$events/result` 和两段式端点，[index.ts:380-387](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L380-L387)），所以实测 `POST /api/$events` → **404 `not found`**（owner peer 也一样）。
  - `$events/result` 对非 owner 直接拒绝，源码固定文案（[index.ts:502-504](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L502-L504)）。实测（`interactions:'answer'` 的非 owner Peer）：`gateway/invocation-unavailable`，message `only owner Peers answer forwarded Remote events`；owner Peer 同调用走到别的分支（`gateway/internal: invalid Remote event result`），证明差别只在 principal。
  - 即使 `interactions:'answer'`，事件流对非 owner 也**只送广播帧、不送 waterfall**：`answers: peer.principal.kind === 'owner'`（[index.ts:583-584](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L583-L584)），waterfall 只投给 `answers` 的 client（[index.ts:693-694](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L693-L694)）。

结论：**非 owner 设备不能参与审批**，这是设计边界（README 第 87 行"交互参与仅限 owner"）。对 M2 的直接影响：如果读写档允许设备 `session/prompt`，而这次提示词触发的工具需要审批，那么该请求只能由 owner 侧的应答者（owner 浏览器，或 Host 侧自动应答插件）回答；设备侧**没有**任何路径能回答，超时/无应答者时按策略拒绝关闭（`unavailable` → 工具失败）。

### 7.2 exact Fetch route：对非 owner 恒 403

`createSharedFetchHandler` 命中 exact route 后再判 principal，非 owner 直接 403，注释写明"exact routes bypass Gateway access checks"（[rpc-host.ts:216-223](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L216-L223)）；README 第 86 行把它列为已知限制。实测（policy 已注册、会话已授权）：

| 路由 | 只读设备 | owner |
|---|---|---|
| `GET /api/session.export?sessionId=…` | **403 `forbidden`** | 200 |
| `GET /api/file?path=…`（附件/文件交付） | **403 `forbidden`** | 200 |

对照：未认领端点 `POST /api/does.not.exist` → 404（[rpc-host.ts:226-228](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L226-L228)），说明 403 来自 exact-route 分支而不是路由本身不存在。**图片预览、文件下载、会话导出对非 owner 设备永久不可用**，与 policy 无关。

### 7.3 流式端点：不是权限问题，是载体问题

实测把 `session/follow` 打到共享 `/api`（策略允许该 action）：

```json
{"result":{"ok":false,"error":{"code":"gateway/signature-invalid",
 "message":"typert gateway: session/follow: stream Remote methods must be opened through the stream carrier",
 "details":{"endpoint":"session/follow"}}}}
```

同一个策略下 `session/events`（unary）200 ok。也就是说**只读策略是正确的，但 UI 真正用的 `follow`/`observe*`/`control`/`remoteAccess/follow` 全部需要 mux WebSocket**（§7.1 同一条通道）。S1 已经证明共享 Fetch 没有 upgrade 入口（426），本次把失败精确到"方法级 + 具体错误码"。

## 8. 对 M2 的建议

### D2：两档权限能不能落地？—— 能，但要按下面三条改写

1. **采用"端点白名单"而不是黑名单。** 只读档就用 §3 的两张表；不要用"去掉写方法"的思路，因为 `session/initializeDefaultModel`（写默认模型）、`session/openWorkspacePath`（在主机上打开文件/应用）、`session/selectModel`、`session/updateQueue`、`settings/openSettingsDocument` 这些名字不像写操作的端点会漏。建议把两张表做成连接器的一等常量，并与 `dsh-api-session-controller` 的 `@Remote` 清单做启动期对账（发现新端点就报警，而不是默认放行）。
2. **`session/list` / `session/search` / `session/control` 必须同时出现在 global 和 session 两个 role 里**，否则列表静默变空（§4.3），这是唯一会产生"错误数据而非错误码"的坑。
3. **授权是"按会话 id"的，连接器必须自己维护 id 集合**：`create`/`fork` 返回后立即 `grantSession(newId)` + `invalidate()`；撤销同理。不要指望"设备创建的会话自动属于设备"（§4.5）。

### D4：撤销与 UI

4. **撤销可即时**（4–5 ms，fail-closed，不依赖 `invalidate`），可以放心把"改 bindings + invalidate"作为唯一的撤权通道。但**已打开页面的实时灰化**需要 `remoteAccess/follow` 流——共享 Fetch 通道给不了，必须走 mux WS（或自建 SSE/WS，把 `follow`/`upsert`/`remove` 帧转发过去）。
5. **UI 数据契约够用**（§6），只要两档的 action 集合与 UI 实际询问的 action 对齐；额外建议给快照补一个"拒绝原因"来源（现在只有 `denied.details.reason`），否则只读页面无法解释为什么按钮是灰的。

### 必须换实现方式（策略层无解）的能力

| 能力 | 现状 | M2 选择 |
|---|---|---|
| 审批应答 | 只能 owner Peer（§7.1） | 设备不参与审批：需在连接器/产品层说明"设备发起的工具调用需 owner 侧应答者，否则拒绝关闭"；要设备可应答，只能走 S1 路径 A（把 mux WS 代理到主监听，设备携带 owner 级凭证）或 Host 侧自动应答插件 |
| 文件/图片/导出（exact route） | 非 owner 永久 403（§7.2） | 或把这些能力改成 Remote 方法（需要上游），或让设备走 owner 级凭证（= 放弃非 owner 语义），或走路径 A |
| 流式 UI（follow/observe/control、审批事件、快照推送） | 共享 Fetch 无 stream carrier（§7.3） | 必须代理 mux WS 或自建等价通道；只读档也一样，否则"只读页面"看不到实时消息 |
| 创建者自动获得新会话授权 | 无此语义（§4.5） | 连接器动态 grant（推荐，成本低） |
| 带显式 id 的新建 | 资源不存在 → 无 binding → 必拒（§4.4） | 要求客户端不带 id，或由连接器预先把该 id 加进 bindings |
| 载荷级/字段级脱敏 | 只能整条给或不给（§4.6） | 若产品需要"只读但不能看主机绝对路径"，只能另做一层投影端点（上游改动） |

一句话给 D2/D4：**"资源 + 端点 action + 两套 bindings" 足以表达两档权限**（读档纯读、写档真写、按会话隔离、即时撤销），**但"M2 设备可用"不等于"M2 权限可表达"**——共享 Fetch 通道缺流、缺 exact route、缺审批应答，这三项决定了设备端要么走 S1 的路径 A（代理 mux WS），要么接受"只读且无实时流"的裁剪版。

## 9. 未验 / 限制

- 未验真实 mux WebSocket 上的非 owner 事件流行为（本次只验到"HTTP 通道不可达"+源码 `answers===owner`）；结论依据是源码 + README 第 87 行，不是跨机实测。
- 未验 TLS、真实跨机、多设备并发；沿用 S1 的"loopback + 每请求选 Peer"模拟方式。
- `settings/update` 用不存在的 namespace 触发 handler 层 `settings/rejected` 来证明"策略放行"，**没有真的写设置**。
- `session/prompt`（rw）真的入队了一条消息（`accepted:true`），后续模型调用没有 API key 会在后台失败；不影响权限结论。
- 只测了 `session/*`、`settings/*`、`$events*`、exact routes；`workspace/*`、`jobs/*`、`terminal/*`、`skills/*`、`fileReferences/*` 未纳入矩阵（方法学相同，action 表需按各自 README 补齐）。
- 本次的 `device-ro`/`device-rw` 是两个 principal kind；真实连接器也可以用"一个 kind + bindings 按设备分档"，语义等价（`bindings(principal)` 拿到 deviceId 就能分流）。

## 10. 证据文件与源码索引

证据（`spikes/s3/evidence/`）：

- `probe-results.json` — 62 条：每条含请求体、HTTP 状态、完整信封（大响应截断于 2500 字符，文件里 `bodiesTruncatedAt` 标注）、客户端耗时、期望值；`sessions` 字段记录本次使用的会话 id。
- `server-evidence.json` — 99 条服务端视角记录（peer、endpoint、requestBody、status、responseBody、durationMs）+ index 注入行 + 启动事实（Peer id / principal / interactions）。
- `measurements.json` — 不入记录的大数字：`settings/describe` 39 758 字符、`session/list`（4 行）4 043 字符、撤销延迟 4–5 ms、owner/ro 行数 18/4。
- `dump-config.yml` — 隔离 profile 的合成配置（含 `dsh-s3-spike` bundle 层）。

代码：

- `bundle/index.js` — 共享通道监听 + 5 个 Peer + 两个 policy + `/as/<peer>/api/…` + `POST /_s3/control`（`snapshot` / `setMode`（可 `invalidate:false`）/ `setSessionRoleKeepsList` / `setExtraSessionActions` / `grantSession` / `peers`）。
- `probe.mjs` — 驱动与断言（矩阵、exact route、index 注入、流式失败模式、撤销计时）。
- `tools/asar-list.mjs` — asar 头解析（rg 无法在 asar 内遍历；用它列出/抽取成员后再 grep）。

源码依据（行号为本次安装版本）：

| 结论 | 位置 |
|---|---|
| 共享通道 exact route 403 / 未认领 404 / 信封形状 | [rpc-host.ts:207-232](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L207-L232)、[376-393](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-client-connection\src\rpc-host.ts#L376-L393) |
| `decide()` 每次重读 bindings / 资源独立 / deny 原因 | [remote-access/src/index.ts:199-222](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L199-L222) |
| `allows()` 列表过滤 | [index.ts:235-244](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L235-L244) |
| 快照/grants 的计算口径 | [index.ts:253-257](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L253-L257)、[355-376](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L355-L376) |
| 同一 kind 不能重复注册 / invalidate 语义 | [index.ts:153-181](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L153-L181) |
| index 注入 | [index.ts:138-142](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\src\index.ts#L138-L142) |
| `session` 资源 resolver（含 create 带 id） | [session-controller/src/index.ts:92-107](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L92-L107) |
| 列表/控制流按会话过滤 | [index.ts:281-285](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L281-L285)、[630-648](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L630-L648) |
| 端点清单与资源（`@Remote`） | [index.ts:281-649](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-session-controller\src\index.ts#L281-L649)、[settings-controller/src/index.ts:97-166](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-settings-controller\src\index.ts#L97-L166) |
| `$events` 只在 mux 流上 / unary 不认领 | [gateway/src/index.ts:380-387](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L380-L387)、[534-539](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L534-L539) |
| 非 owner 不能应答审批 | [index.ts:497-521](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L497-L521)、[583-584](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L583-L584)、[693-694](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L693-L694) |
| 流式方法必须走 stream carrier | [index.ts:461-470](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-gateway\src\index.ts#L461-L470) |
| 审批 seam / 无内置应答者 | [dsh-user-approval/README.zh.md:32](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-user-approval\README.zh.md#L32)、[:167](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-user-approval\README.zh.md#L167) |
| 权限语义总纲（binding / 快照 / 列表 / 事件 / 已知限制） | [remote-access/README.zh.md:38](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L38)、[:40](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L40)、[:42](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L42)、[:57](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L57)、[:68](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L68)、[:83-91](C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-api-remote-access\README.zh.md#L83-L91) |
