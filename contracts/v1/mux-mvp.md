# hub ↔ connector 隧道协议（MVP，v0）

> 定位：`contracts/v1/mux.md` 的**最小可运行子集**。先把链路打通，再补窗口/背压/WS 帧。
> 传输：**TCP + 9 字节头**（不用 WSS：hub 端没有 WebSocket 服务实现，且生产环境由 Caddy 终止 TLS 后转 TCP）。帧布局与 `mux.md` §3 一致，便于以后切换载体。
> 端口约定（本机）：hub 客户端 HTTP `8787`，agent 隧道 `8788`。

## 1. 帧

```
0        1        2        3        4        5        6        7        8
+--------+--------+--------+--------+--------+--------+--------+--------+
| type   |            streamId (uint32)       |            length (uint32)      |
+--------+------------------------------------+---------------------------------+
| payload (length bytes, 0..1048576)                                          |
```

- 全部大端；`length` 是 payload 字节数。
- `streamId = 0` 只用于连接级帧（HELLO/HELLO_OK/PING/PONG）。

## 2. 帧类型（MVP 只用这些）

| type | 名称 | 方向 | payload |
|---|---|---|---|
| `0x01` | `HELLO` | agent → hub | JSON：`{ token, hostId, name, version }` |
| `0x02` | `HELLO_OK` | hub → agent | JSON：`{ hostId, maxStreams }`；鉴权失败则发 `CLOSE` 后断开 |
| `0x03` | `OPEN` | hub → agent | JSON：`{ method, path, headers, upgrade? }`；`upgrade: true` 表示 upgrade 流 |
| `0x04` | `OPEN_OK` | agent → hub | JSON：`{ status, headers, upgrade? }`；upgrade 流成功时 `status` 为 `101` |
| `0x05` | `DATA` | 双向 | 原始字节（HTTP body / 响应体 / upgrade 双向字节流） |
| `0x07` | `END` | 双向 | 空；请求体结束（hub→agent）或响应体结束（agent→hub） |
| `0x08` | `CLOSE` | 双向 | JSON：`{ reason }`；中止该流 |
| `0x09` | `PING` | 双向 | 8 字节时间戳 |
| `0x0A` | `PONG` | 双向 | 同上回显 |

## 3. 生命周期

1. agent 连上 TCP，发 `HELLO`；hub 校验 `token` 与 `hostId`，回 `HELLO_OK`，把连接登记为 `hostId` 的活跃 agent（同 hostId 新连接顶掉旧连接）。
2. 客户端请求到达 hub 的 `/h/<hostId>/...`：hub 分配 `streamId`（从 1 单调递增，不复用），发 `OPEN`（path 已去掉 `/h/<hostId>` 前缀，保留 query）。
3. agent 收到 `OPEN`，向本地主监听发起同 method/path 的请求，回 `OPEN_OK`（状态+headers），随后 `DATA`…`END`。
4. hub 把 `OPEN_OK` 写成客户端响应头，`DATA` 直接写响应体，`END` 结束。
5. 客户端断开：hub 向 agent 发 `CLOSE`；agent 中止本地请求。
6. agent 断开：hub 对所有活跃流发 `CLOSE`，登记表移除该 host。

### 3.1 upgrade 流（WebSocket 透传）

浏览器对 `/h/<hostId>/<rest>` 发 `Upgrade: websocket` 时，hub 不再走普通 HTTP
请求（那条路会剥掉逐跳头），而是开一条 **upgrade 流**。隧道的帧类型不变，
`DATA` 只承载字节，不解析 WebSocket 帧，也不参与 `ping/pong`、子协议或分片：

1. 浏览器 upgrade 到达 hub：hub 校验 `hub_session` 与 host 在线，分配 `streamId`，发
   `OPEN { method, path, headers, upgrade: true }`。
   - `headers` **保留**握手头：`upgrade`、`connection`（统一写成 `Upgrade`）、
     `sec-websocket-key`、`sec-websocket-version`、`sec-websocket-protocol`、
     `sec-websocket-extensions`、`origin`、`cookie` 等；只去掉 `keep-alive`、
     `transfer-encoding`、`proxy-*` 这类真正无意义的逐跳头。
2. 客户端在 101 之前已经发出的字节（Node 解析器放在 upgrade 回调的 `head` 里）
   紧跟在 `OPEN` 之后作为**首块 `DATA`** 发出。
3. agent 收到 `OPEN.upgrade` 后向本地主监听发起同样的 upgrade 请求（注入本机 owner
   cookie）。`OPEN_OK { status: 101, headers, upgrade: true }` 表示握手成功；
   随后双向原始字节都走 `DATA`。
4. hub 收到 `101` 后，把 `HTTP/1.1 101 Switching Protocols` 加 agent 返回的握手头
   （`upgrade`、`connection`、`sec-websocket-accept`、`sec-websocket-protocol`、
   `sec-websocket-extensions` 等）**原样**写回浏览器 socket，之后与 `DATA` 互转。
5. 任一侧关闭：发 `CLOSE` 并销毁对端 socket。`END`（agent→hub）表示上游关闭，
   hub 对浏览器 socket 做 `end()`。
6. `OPEN_OK` 不是 `101`（例如上游 `403`）：hub 把该状态行与响应头写回浏览器并
   关闭连接，同时向 agent 发 `CLOSE { reason: 'upstream_not_101' }`；不会留下半开连接。

> 该流只保证**字节级透明**。WebSocket 的掩码、分片、`ping/pong`、关闭帧语义
> 全由两端端点自己处理；隧道不感知。子协议与扩展由 `sec-websocket-*` 头原样协商。

## 4. 认证（MVP）

- 单账号：hub 的环境变量 `HUB_PASSWORD`（默认 `dsh-dev`），登录后发 `hub_session` cookie（HMAC 签名，密钥 `HUB_SECRET`，未配置则启动时随机生成）。
- agent token：环境变量 `HUB_AGENT_TOKEN`（默认 `dev-agent-token`）；`HELLO.token` 必须与之相等。
- 不做多租户、不做票据、不做每设备撤销——这些是 M2/M6 的范围。

## 5. 明确不做（MVP）

- 流控窗口（`WINDOW`）、背压计数：先用 TCP 背压（`DATA` 写不动时暂停 agent socket）。
- WebSocket **帧级**能力：不做掩码、分片重组、`ping/pong` 应答、close code 解释；
  这些由浏览器与 dsh web 自己完成，隧道只搬字节（见 §3.1）。
- 多主机、账号体系、TLS：本机 HTTP 验证；公网部署由 Caddy + systemd 承担。
