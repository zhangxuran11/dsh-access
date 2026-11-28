# hub 部署：Ubuntu 24.04 LTS

> 状态：部署计划，未落脚本。目标机：Ubuntu 24.04 LTS x86_64（22.04 亦可），公网 VPS。
> 适用组件：`dsh-access-hub`（账号 + edge），见 [fleet 网关](../docs/fleet网关.md) 与 [hub API](../contracts/v1/hub-api.yaml)。

## 1. 规格

| 项 | 建议 |
|---|---|
| 系统 | Ubuntu 24.04 LTS（长期支持） |
| CPU/内存 | 2 vCPU / 4 GB 起步；多主机并发再扩 |
| 磁盘 | 40 GB SSD（日志 + Postgres + 备份暂存） |
| 网络 | 公网 IPv4；可选 IPv6；带宽是主要成本 |
| 域名 | `app.dsh-access.example`（控制面）、`*.dsh-access.example`（Host 入口） |
| 时区 | UTC（日志统一），客户端本地化显示 |

## 2. DNS 与 TLS

- A/AAAA：`app` → VPS；`*` → VPS。
- 通配证书必须 **DNS-01**（HTTP-01 不能签 `*.`）。
- 方案 A（推荐）：Caddy + Cloudflare DNS 插件：

```caddyfile
{
  email ops@example.com
}

app.dsh-access.example {
  reverse_proxy 127.0.0.1:8787
}

*.dsh-access.example {
  tls {
    dns cloudflare {env.CF_API_TOKEN}
  }
  reverse_proxy 127.0.0.1:8787
}
```

> 官方 Caddy 二进制不带 DNS 插件，需要 `xcaddy build --with github.com/caddy-dns/cloudflare` 或 `caddy add-package`；证书到期由 Caddy 自动续。`CF_API_TOKEN` 通过 systemd 的 `Environment=` 注入，不要写进 Caddyfile。

- 方案 B：nginx + certbot（`--dns-cloudflare`）签通配证书，再反代到 `127.0.0.1:8787`。
- 反向代理必须**保留 Host**；WebSocket 升级要透传（Caddy 默认支持，nginx 需 `proxy_http_version 1.1` + `Upgrade`/`Connection`）。

## 3. 依赖

```sh
# Node 22 LTS（NodeSource）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs postgresql caddy ufw fail2ban chrony

# Postgres 16（Ubuntu 24.04 自带）
sudo -u postgres createuser dsh-access
sudo -u postgres createdb -O dsh-access dsh_access
```

- Node 固定大版本；`corepack`/`pnpm` 按 hub 仓库 lockfile。
- Postgres 走本地 Unix socket，`pg_hba.conf` 用 `peer`，不开放 5432。

## 4. 目录与用户

```sh
sudo useradd --system --home /opt/dsh-access --shell /usr/sbin/nologin dsh-access
sudo mkdir -p /opt/dsh-access/releases /var/lib/dsh-access /etc/dsh-access
sudo chown -R dsh-access:dsh-access /opt/dsh-access /var/lib/dsh-access
sudo chmod 700 /etc/dsh-access
```

```
/opt/dsh-access/
├─ releases/<version>/
├─ current -> releases/<version>
/var/lib/dsh-access/        # 运行数据（日志、临时）
/etc/dsh-access/
├─ hub.env                  # 600
├─ ticket.key               # 600，Ed25519 私钥
├─ session.key              # 600，cookie 签名
└─ agc-push.json            # 600，Push Kit 服务端凭据
```

## 5. 环境变量（示例）

```sh
NODE_ENV=production
PORT=8787
PUBLIC_BASE_URL=https://app.dsh-access.example
EDGE_BASE_URL=https://dsh-access.example
DATABASE_URL=postgres:///dsh_access?host=/var/run/postgresql
TICKET_SIGNING_KEY_FILE=/etc/dsh-access/ticket.key
SESSION_SECRET_FILE=/etc/dsh-access/session.key
AGC_PUSH_CREDENTIALS_FILE=/etc/dsh-access/agc-push.json
```

- 所有密钥文件 `600`，属主 `dsh-access`；不进 git、不进镜像。
- **ticket 私钥必须备份**：丢失后所有 Host 需要重新注册公钥。

## 6. systemd

`/etc/systemd/system/dsh-access-hub.service`：

```ini
[Unit]
Description=dsh-access hub
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=dsh-access
Group=dsh-access
WorkingDirectory=/opt/dsh-access/current
EnvironmentFile=/etc/dsh-access/hub.env
ExecStart=/usr/bin/node /opt/dsh-access/current/dist/server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/dsh-access
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-access-hub
sudo journalctl -u dsh-access-hub -f
```

## 7. 防火墙与 SSH

```sh
sudo ufw default deny incoming
sudo ufw default allow outgoing
sudo ufw allow 80/tcp     # ACME HTTP-01 兜底
sudo ufw allow 443/tcp
sudo ufw allow from <管理 IP> to any port 22 proto tcp
sudo ufw enable
```

- `PermitRootLogin no`、`PasswordAuthentication no`、仅密钥登录。
- `fail2ban` 保护 SSH；`unattended-upgrades` 自动安全更新。
- 只出站访问华为 Push 端点；不需要入站到 Host。

## 8. 备份与恢复

每日：

```sh
sudo -u postgres pg_dump -Fc dsh_access > /var/backups/dsh-access-$(date +%F).dump
sudo tar -C /etc -czf /var/backups/dsh-access-keys-$(date +%F).tgz dsh-access
```

- 备份到对象存储/另一台机器；保留 14–30 天。
- 恢复演练：新机 → 装 Postgres → 恢复 dump 与 `ticket.key`/`session.key` → 启 hub。
- 只备份库不备份 ticket 私钥，等于所有 Host 失效。

## 9. 监控与日志

- 健康检查：`GET /fleet/health`，外部拨测 1 分钟。
- TLS 到期：Caddy 自动续；另设到期告警。
- 资源：CPU、内存、磁盘、带宽；`journalctl` 保留 14 天。
- 审计：`/fleet/audit` 与应用日志分离；日志脱敏（token/cookie 不落盘）。
- 告警：主机离线、5xx 比例、登录失败、证书 < 14 天。

## 10. 发布与回滚

```sh
# 新版本解到 releases/<version>，跑迁移，再切 current
sudo -u dsh-access ln -sfn /opt/dsh-access/releases/0.1.0 /opt/dsh-access/current
sudo systemctl restart dsh-access-hub
```

- 先迁移后切；迁移必须向后兼容一个版本。
- 回滚：切回上一个 `releases/`，重启；数据库迁移不做破坏性变更。
- Node/hub 版本与 `contracts/v1` 协议版本分开记录。

## 11. 规模与成本

- 2 vCPU/4 GB 可支撑小规模机队（数十连接、低频交互）。
- 成本主要在**转发带宽**（图片/附件/终端输出）；设置流上限与每 Host 限速。
- 需要更高可用时：多实例 + 共享 Postgres + 负载均衡；mux 是有状态连接，需按 hostId 粘性路由。

## 12. 合规与网络位置

- 中国大陆 VPS + 域名对外提供 Web 服务需要 ICP 备案；不备案可考虑香港/新加坡，但延迟更高。
- 备案不因“自用/不收费”而豁免。
- 第三方托管时，edge 终止 TLS 会看到明文；自托管 VPS 可接受；否则走 TLS passthrough（后续）。

## 13. 与 Windows/鸿蒙客户端的关系

- 客户端只连 `app.`（控制面）与 `*.`（Host 入口），不直连 VPS 其它端口。
- Windows 客户端登录需要 hub 提供设备码/Bearer 会话（见 [windows客户端.md](../docs/windows客户端.md) §3.1 与 hub API 的 `/fleet/auth/device/*`），这是 F1 的增量。
