# deploy

公网 hub 与可选隧道的部署物料，暂未落脚本。

## 目标环境

- **Ubuntu 24.04 LTS**（x86_64，公网 VPS），完整步骤见 [ubuntu.md](ubuntu.md)
- 域名：`app.dsh-access.example`（控制面）、`*.dsh-access.example`（Host 入口）
- 反向代理：Caddy（通配证书走 DNS-01）或 nginx + certbot
- 数据库：Postgres 16（本地 socket）
- 进程：systemd（`dsh-access-hub.service`）

## 规划内容

- `systemd/`：hub 单元与 env 模板
- `caddy/`：`app.` 与 `*.` 的站点配置
- `frps/`：C 方案未落地时的退路（单机隧道）
- `env.example`：域名、证书、AGC Push 凭据的引用方式（值走 secrets，不进仓库）
- 备份、监控、证书到期检查

## 前置

- 域名与 DNS：`*.dsh-access.example` → hub VPS
- TLS：Caddy/ACME DNS-01 或已有通配证书
- 国内 VPS 需备案；海外 VPS 无备案但有延迟
- 账号服务托管方式未定（自托管 / 第三方），见 [../docs/fleet网关.md](../docs/fleet网关.md) §10
