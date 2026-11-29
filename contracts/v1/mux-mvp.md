# hub ↔ connector 隧道协议（MVP，v0）

> 定位：`contracts/v1/mux.md` 的**最小可运行子集**。先把链路打通，再补窗口/背压。
> 传输：**WebSocket（生产 `wss://`，本机可用 `ws://`）+ 9 字节头**。公网只暴露
> hub 的 443（hub 自己终止 TLS）：
>
> ```
> 公网 443（hub 单进程，https）
>   ├─ /h/<hostId>/...   客户端（HTTP 与 upgrade 代理）
>   └─ /agent            connector 的 WSS 通道
> ```
>
> 每条**二进制消息**恰好承载一个 mux 帧（9 字节头 + payload），帧布局与
> `mux.md` §3 一致。裸 TCP 隧道降级为本地测试/兼容选项（`HUB_TUNNEL_PORT`），
> 不再是生产必需项。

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
- WebSocket 消息体上限 = 1 MiB payload + 9 字节头（刚好装下一个最大帧）；
  超过上限的连接以 close code `1009` 关闭。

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

1. agent 连 `wss://<hub>/agent`（本机可为 `ws://`）。握手请求带
   `Authorization: Bearer <token>` 与 `X-DSH-Host-Id: <hostId>`；hub 校验通过后
   回 `101`，否则回 `401` 并断开。**握手鉴权不能替代 HELLO**：连上后 agent 仍
   必须发 `HELLO { token, hostId, name, version }`；hub 再校验一次 `token` 与
   `hostId` 格式，回 `HELLO_OK`，把连接登记为 `hostId` 的活跃 agent（同 hostId
   新连接顶掉旧连接）。
2. 客户端请求到达 hub 的 `/h/<hostId>/...`：hub 分配 `streamId`（从 1 单调递增，不复用），发 `OPEN`（path 已去掉 `/h/<hostId>` 前缀，保留 query）。
3. agent 收到 `OPEN`，向本地主监听发起同 method/path 的请求，回 `OPEN_OK`（状态+headers），随后 `DATA`…`END`。
4. hub 把 `OPEN_OK` 写成客户端响应头，`DATA` 直接写响应体，`END` 结束。
5. 客户端断开：hub 向 agent 发 `CLOSE`；agent 中止本地请求。
6. agent 断开（含 WS close / TCP close / 错误）：hub 对所有活跃流发 `CLOSE`，登记表移除该 host。

### 3.0 WebSocket 承载与握手

- 路径固定 `/agent`，`GET` + `Upgrade: websocket` + `Sec-WebSocket-Version: 13`。
- 认证头：`Authorization: Bearer <HUB_AGENT_TOKEN>`（常量时间比较）与
  `X-DSH-Host-Id`（`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`）。失败回 `401` 并断开；
  非 WebSocket 握手回 `400`；普通 `GET /agent`（无 Upgrade）回 `426`。
- 帧约定：**每条二进制消息 = 一个 mux 帧**。客户端帧必须掩码；服务端帧不掩码。
  分片（continuation）在 WS 层重组后按一条消息交给 mux 解码器；文本消息以
  `1003` 关闭；`ping` 自动回 `pong`；`close` 回显后关闭，并触发 host 下线，
  与 `socket.on('close')` 语义一致。
- 心跳：浏览器/undici 的 WebSocket API 不暴露 ping/pong，因此**保留应用层
  `PING`/`PONG` 帧**（25s 一次），WS 控制帧 ping/pong 仍按 RFC 处理。
- TLS：hub 配置 `HUB_TLS_CERT` + `HUB_TLS_KEY` 时用 `node:https` 直接终止 TLS，
  `/agent` 即 `wss://`；否则为明文 `http://`（可由外层反代终止）。两种模式走
  完全相同的路由与帧逻辑。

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
- agent token：环境变量 `HUB_AGENT_TOKEN`（默认 `dev-agent-token`）。WS 握手头与 `HELLO.token` 都必须与之相等（两处都校验）。
- 不做多租户、不做票据、不做每设备撤销——这些是 M2/M6 的范围。

## 5. 明确不做（MVP）

- 流控窗口（`WINDOW`）、背压计数：DATA 写不动时暂停 agent 连接读取（TCP 路径暂停 socket，WS 路径暂停底层 TCP 读），依赖传输层背压。
- WebSocket **扩展**：不协商 `permessage-deflate`（101 不回 `Sec-WebSocket-Extensions`），不做子协议协商；WS 层的掩码、分片重组、ping/pong、close 由 hub 的 `/agent` 服务端自己实现（见 §3.0）。
- 多主机、账号体系、证书自动签发（ACME）：TLS 只接受 PEM 文件；公网证书由部署方提供。
