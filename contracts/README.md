# contracts（占位）

三仓库共享的协议与数据契约。

## 现状

- 客户端 ↔ Host 契约：[../docs/接口契约.md](../docs/接口契约.md)（v1.0-draft）。
- hub ↔ agent 协议：[v1/mux.md](v1/mux.md)。
- 控制面 API：[v1/hub-api.yaml](v1/hub-api.yaml)。
- `v1/` 统一放机器可读定义；稳定后把 `接口契约.md` 的 OpenAPI/事件 schema 也迁进来。

## 规则

- 契约版本独立于仓库版本，请求头 `X-DSH-Access-Protocol`。
- 实现仓库不各自复制长期副本；构建时按顶层 tag 取用。
- 破坏性变更升主版本，旧版本保留一个发布周期。

## 消费者

| 仓库 | 使用部分 |
|---|---|
| `dsh-access-connector` | 客户端入口、设备凭证、事件帧、审批桥 |
| `dsh-access-hub` | 账号/主机/票据、edge 路由、推送事件 |
| `dsh-access-harmony` | 登录、主机列表、设备密钥、事件流 |
