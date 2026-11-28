# contracts/v1（草案）

> 状态：draft，2026-11-28。三仓库共享；冻结前允许改动。

## 文件

| 文件 | 内容 | 消费者 |
|---|---|---|
| [mux.md](mux.md) | host agent ↔ edge 的多路复用协议（帧、流控、WS 隧道、错误） | hub、connector |
| [hub-api.yaml](hub-api.yaml) | 控制面 OpenAPI：账号、主机、设备、票据、推送、审计 | hub、harmony、windows（后续 web） |
| [../../docs/接口契约.md](../../docs/接口契约.md) | 客户端 ↔ Host 的入口契约（设备凭证/事件/审批） | connector、客户端 |

## 边界

- `mux.md` 只定义 agent 与 edge 之间；客户端看不到。
- `hub-api.yaml` 只定义控制面；客户端流量走 edge 的路由，不经过这些 API。
- Host 侧认证（票据验签、设备 cookie、capability、审批）仍由 connector 负责，`接口契约.md` 是准绳。
- edge **不做客户端认证**：按 `hostId` 转发；票据由 Host 消费。

## 版本

- 协议版本：`X-DSH-Access-Protocol: 1`；mux 子协议 `dsh-access-mux.v1`。
- 破坏性变更升主版本，旧版本保留一个发布周期。
- 新增字段/帧类型不破坏旧端；未知帧忽略，未知控制帧 `GOAWAY protocol/error`。

## 待定

- 票据是否需要 challenge-response（当前是 5 分钟单次 magic link）。
- edge 是否支持 TLS passthrough（v1 终止 TLS，自托管可接受）。
- 多租户字段（当前单账号起步，schema 预留 `accountId`）。
- Push 适配接口：hub 统一发，还是 Host 直连 AGC（当前 hub 代理）。
