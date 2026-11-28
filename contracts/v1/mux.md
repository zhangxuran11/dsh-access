# hub ↔ host agent 多路复用协议 v1（草案）

> 状态：draft，2026-11-28。归属 `contracts/v1/`，消费者：`dsh-access-hub`（edge）、`dsh-access-connector`（agent）。
> 参考设计：[../../docs/fleet网关.md](../../docs/fleet网关.md)。控制面 API 见 [hub-api.yaml](hub-api.yaml)。

## 1. 角色与原则

- **host agent**：插件进程内的出站客户端。启动后向 edge 建立**一条** WSS；断线重连；不监听公网端口。
- **edge**：公网入口。按客户端请求的 `Host`（`<hostId>.dsh-access.example`）找到对应 agent，开一条流转发。
- **edge 不做身份认证**：它只做 TLS、路由、限流与审计。客户端认证（票据/设备 cookie）由 Host 自己完成，票据由 hub 控制面签发、Host 用 hub 公钥验签。
- 一条连接承载多个流；流是双向字节管道，HTTP 与 WebSocket 都走它。

## 2. 传输与握手

```
wss://edge.example.com/agent
Authorization: Bearer <agentToken>
Sec-WebSocket-Protocol: dsh-access-mux.v1
```

- TLS 1.3；token 只放 `Authorization`，**不进 URL/query**。
- 连接建立后，agent 发 `HELLO`（streamId 0），edge 校验 token 与 `hostId` 绑定后回 `HELLO_OK`。
- `HELLO` payload：

```json
{ "hostId": "h_01J…", "name": "office-pc", "version": "0.1.0", "clientKinds": ["harmony", "windows"], "startedAt": "2026-11-28T12:00:00Z" }
```

- `HELLO_OK` payload：

```json
{
  "hostId": "h_01J…",
  "protocol": 1,
  "serverTime": "2026-11-28T12:00:01Z",
  "heartbeatSec": 25,
  "maxStreams": 256,
  "initialWindow": 262144,
  "maxWindow": 1048576,
  "maxBodyBytes": 67108864
}
```

- 同一 `hostId` 只允许一个活跃连接。新连接通过 `HELLO_OK` 后，edge 向旧连接发 `GOAWAY`（`{"reason":"replaced"}`）并关闭旧连接。

## 3. 帧格式

二进制帧，头 9 字节，整数一律大端：

```
0        1        2        3        4        5        6        7        8
+--------+--------+--------+--------+--------+--------+--------+--------+
| type   |            streamId (uint32)       |            length (uint32)      |
+--------+------------------------------------+---------------------------------+
| payload (length bytes, 0..1048576)                                          |
```

- `streamId = 0`：连接级控制帧。
- `streamId > 0`：edge 分配的流；单调递增，不复用。
- 单帧 payload ≤ 1 MiB；DATA 建议 ≤ 64 KiB，便于背压。

### 帧类型

| type | 名称 | 方向 | 说明 |
|---|---|---|---|
| `0x01` | `HELLO` | agent → edge | 首个帧，streamId 0 |
| `0x02` | `HELLO_OK` | edge → agent | 接受，streamId 0 |
| `0x03` | `OPEN` | edge → agent | 新流，payload 为 JSON |
| `0x04` | `OPEN_OK` | agent → edge | 接受，payload 为 JSON（状态/headers） |
| `0x05` | `DATA` | 双向 | 原始字节 |
| `0x06` | `WINDOW` | 双向 | payload 为 4B 增量 |
| `0x07` | `END` | 双向 | 半关闭（HTTP body 结束） |
| `0x08` | `CLOSE` | 双向 | 重置/取消，payload 为 JSON |
| `0x09` | `PING` | 双向 | 连接级心跳，payload 8B 时间戳 |
| `0x0A` | `PONG` | 双向 | 回显心跳 |
| `0x10` | `WS_TEXT` | 双向 | 一条完整文本消息（UTF-8） |
| `0x11` | `WS_BINARY` | 双向 | 一条完整二进制消息 |
| `0x12` | `WS_CLOSE` | 双向 | payload 为 JSON `{code, reason}`，结束流 |
| `0x13` | `WS_PING` | 双向 | 透传内层 WS ping |
| `0x14` | `WS_PONG` | 双向 | 透传内层 WS pong |
| `0x20` | `GOAWAY` | edge → agent | 维护/替换，payload `{reason, retryAfterSec?}` |

## 4. 流生命周期（HTTP）

1. edge 收到客户端请求，按 Host 找 agent，分配 `streamId`，发 `OPEN`：

```json
{
  "kind": "http",
  "method": "GET",
  "path": "/api/session/list?limit=20",
  "host": "h_01J.dsh-access.example",
  "headers": [["accept", "*/*"], ["cookie", "dsh_access_session=…"]],
  "remoteAddress": "203.0.113.9",
  "requestId": "req_01J…",
  "hasBody": false
}
```

2. agent 连接 `127.0.0.1:<clientPort>`，用 `host` 作为 Host 头，转发 `headers`（去掉 hop-by-hop），追加/覆盖 `x-forwarded-for`、`x-forwarded-proto: https`、`x-forwarded-host`、`x-request-id`。
3. agent 回 `OPEN_OK`：

```json
{
  "status": 200,
  "headers": [["content-type", "application/json"], ["set-cookie", "…"]],
  "hasBody": true
}
```

4. 响应体用 `DATA` 流式回传，最后 `END`。请求体同理：`OPEN.hasBody=true` 后 `DATA…END`。
5. 任一端取消：发 `CLOSE`，对端中止上游并释放。

### 4.1 头与边界

- `headers` 为二元数组，保留重复项（多个 `set-cookie` 必须分别传递）；名称小写。
- edge 去掉 hop-by-hop：`connection`、`keep-alive`、`proxy-*`、`transfer-encoding`、`upgrade`（WebSocket 除外）、`te`、`trailer`。
- agent 同样去掉上游的 hop-by-hop；不转发 trailer。
- `host` 字段保留客户端看到的公网 Host；Host 侧据此做 `trusted-host`/allowlist。
- `remoteAddress` 是 edge 观察到的客户端地址，Host 用它做审计与限速；不要把它当鉴权依据。

### 4.2 首请求票据

- hub 的 `GET /fleet/hosts/{hostId}/ticket` 返回 `url`（形如 `https://h_01J.dsh-access.example/?__dshat=<ticket>`）。
- 客户端打开该 URL；edge 只按 Host 路由并原样转发 query。
- Host 校验票据（hub 公钥、`aud=hostId`、`exp`、`nonce` 未用过），通过后种自己的设备 cookie 并 302 到干净路径。
- edge **不解析、不验证**票据，也不种认证 cookie。

## 5. WebSocket 隧道

- `OPEN.kind = "ws"`，method 固定 `GET`，headers 带 `upgrade`、`connection`、`sec-websocket-*`。
- Host 回 `OPEN_OK` 且 `status = 101` 后，双方进入 WS 帧模式。
- 每条 `WS_TEXT`/`WS_BINARY` 是一条**完整**消息，不做跨帧分片；单条上限 4 MiB。
- 内层 `ping/pong` 用 `WS_PING`/`WS_PONG` 透传；外层 `PING`/`PONG` 只做连接心跳，不混用。
- 任一端关闭：`WS_CLOSE`（`{code, reason}`）后该流结束，不再发 `END`。

## 6. 流控与限额

- 每条流初始窗口 `initialWindow`（256 KiB），上限 `maxWindow`（1 MiB）。
- 接收方消费 `N` 字节后发 `WINDOW`（增量 4B）；发送方 `sendWindow -= N`，不得为负。
- 发送方在窗口为 0 时暂停该流；其它流不受影响。
- 并发流上限 `maxStreams`；超出回 `OPEN_OK 503` 或 `CLOSE stream/limit`。
- 限额默认（可配置）：请求头 ≤ 100 个 / 64 KiB；请求体 ≤ 64 MiB；WS 消息 ≤ 4 MiB；空闲 65s；单请求 300s。

## 7. 错误

`CLOSE` payload：

```json
{ "code": "upstream/timeout", "message": "host did not respond", "retryable": true }
```

| code | 映射 | 说明 |
|---|---|---|
| `host/offline` | 503 | agent 不在线 |
| `stream/limit` | 503 | 超过并发上限 |
| `header/too-large` | 431 | 请求头超限 |
| `body/too-large` | 413 | 请求体超限 |
| `upstream/refused` | 502 | Host 侧拒绝连接 |
| `upstream/timeout` | 504 | 上游超时 |
| `upstream/tls` | 502 | 上游 TLS 失败 |
| `ws/upgrade-failed` | 502 | WebSocket 升级失败 |
| `protocol/error` | 400 | 帧/状态非法 |
| `auth/denied` | 401 | Host 拒绝凭证（由 Host 返回，edge 不生成） |
| `internal` | 500 | agent 内部错误 |

- 连接级错误用 `GOAWAY` + WebSocket close 1008/1011；流级错误只关该流。
- 客户端可见的 HTTP 状态由 Host 或 edge 生成；错误码同时写入 `x-dsh-access-error` 便于排查。

## 8. 重连与故障

- edge 25s `PING`，60s 无 `PONG` 断开。
- agent 断线后指数退避：0.5s、1s、2s… 上限 30s，带 20% 抖动；重连后重新 `HELLO`。
- 连接断开时 edge 对所有在途流发 `CLOSE host/offline`；客户端收到 502/503，不自动重放非幂等请求。
- agent 重启后 `hostId` 不变、token 不变；新连接替换旧连接。
- hub 记录 `host.online/offline` 事件与最后心跳时间。

## 9. 安全

- 只允许 agent 主动出站；edge 不开放任何入站到 Host 的端口。
- token 只走 `Authorization`；日志、错误、审计不得回显 token 或 cookie 原文。
- `hostId` 不可猜测；agent 只能服务自己的 `hostId`，edge 不会把 A 的流转给 B。
- edge 对每个 Host 做速率限制（连接数、请求数、带宽）；异常触发审计告警。
- v1 中 edge 终止客户端 TLS，能看到 HTTP 明文；适用于自托管 hub。第三方托管需后续 TLS passthrough（只按 SNI 路由），不在 v1。
- 票据由 hub 签发、Host 验签；edge 不持有设备私钥，也不能伪造设备。

## 10. 版本

- WebSocket 子协议 `dsh-access-mux.v1`；`HELLO_OK.protocol` 必须为 1。
- 新增帧类型/字段不破坏旧端；删除或改语义升 v2。
- 帧类型未知 → 忽略该帧并记日志；控制帧未知 → `GOAWAY protocol/error`。

## 11. 时序示例

```
client            edge                         agent                host http
  │  GET /api/x    │                              │                     │
  │───────────────>│  OPEN (sid=1)                │                     │
  │                │─────────────────────────────>│  GET /api/x         │
  │                │                              │────────────────────>│
  │                │                              │<────────────────────│
  │                │  OPEN_OK (200)               │                     │
  │                │<─────────────────────────────│                     │
  │                │  DATA … END                  │                     │
  │<───────────────│<─────────────────────────────│                     │
```
