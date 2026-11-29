# dsh-access-hub（占位）

> 本目录是顶层 `dsh-access` 的脚手架占位，**尚未初始化 git**；计划中的独立仓库名为 `dsh-access-hub`。
> 接入真实仓库前，请删除本文件，或先 clone 内容再执行 `git submodule add`。

## 运行（当前实现）

单进程同时服务客户端与 connector，生产形态只需要一个 443 端口：

```
https://<hub>/h/<hostId>/...   客户端（登录、主机列表、HTTP/upgrade 代理）
wss://<hub>/agent              connector 的出站隧道
```

```bash
# 明文（本机开发/外层反代终止 TLS）
HUB_HTTP_PORT=8787 node index.js

# hub 自己终止 TLS：公网只暴露 443，自动不监听裸 TCP
HUB_HTTP_PORT=443 \
HUB_TLS_CERT=/etc/letsencrypt/live/hub/fullchain.pem \
HUB_TLS_KEY=/etc/letsencrypt/live/hub/privkey.pem \
node index.js
```

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `HUB_HOST` | `0.0.0.0` | 监听地址 |
| `HUB_HTTP_PORT` | `8787` | 客户端 HTTP(S) 端口 |
| `HUB_PASSWORD` | `dsh-dev` | 客户端登录密码 |
| `HUB_AGENT_TOKEN` | `dev-agent-token` | connector 的 bearer token（WS 握手与 HELLO 双重校验） |
| `HUB_SECRET` | 随机 | 会话 cookie 签名密钥 |
| `HUB_TLS_CERT` / `HUB_TLS_KEY` | 无 | 同时配置时用 `node:https` 终止 TLS；只配置一个会启动报错 |
| `HUB_TUNNEL_PORT` | 无 TLS 时 `8788`，有 TLS 时不监听 | 兼容用的裸 TCP 隧道；`0` 表示明确关闭 |

测试：`npm test`（`node --test --experimental-test-isolation=none`）。

端到端验证（真实 connector 走 ws/wss，含 TLS 自签证书）：

```bash
node scripts/e2e-ws.mjs
```

## 职责

公网服务端（账号 + 会合 + edge 路由 + 推送适配）：

- 账号登录（passkey/OTP）、设备注册与公钥
- 主机注册、主机目录、在线状态
- 短期票据签发（绑定设备公钥）
- 按 `hostId` 路由客户端流量到 Host 的出站连接
- 多路复用协议与流控
- 推送代理（Push Kit 适配在客户端仓库）
- 审计、限流、TLS/证书

## 不负责

会话内容解析、agent loop、工具语义、审批策略、客户端 UI。

## 相关文档

- fleet 网关：[../docs/fleet网关.md](../docs/fleet网关.md)
- 接口契约：[../docs/接口契约.md](../docs/接口契约.md)
- 实施计划：[../docs/实施计划.md](../docs/实施计划.md)
- 仓库结构：[../docs/仓库结构.md](../docs/仓库结构.md)

## 下一步

1. 建远程仓库 `dsh-access-hub`；
2. 删除本占位 README，接入为 submodule；
3. 先跑 F0：自建帧 vs yamux、WS 升级、背压、通配子域；
4. F1 做账号 + 主机注册 + 列表 + presence，不碰数据面。
