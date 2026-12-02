# deploy

hub 与隧道的部署物料。分两套：

| 文档 | 适用 | 形态 |
|---|---|---|
| [hub.md](hub.md) | **当前实现**（`hub/` 里的 MVP） | 单进程 Node、JSON 账户文件、无数据库 |
| [ubuntu.md](ubuntu.md) | 未来规划 | Postgres、Caddy 通配子域、`/fleet/*` |

现网（`xrzhang.online`）跑的是前者；按 hub.md 部署，不要照 ubuntu.md 上 Postgres。

## 文件

- [hub.md](hub.md)：从零部署、TLS 两种方案、验证、备份、升级、故障排查
- [hub.env.example](hub.env.example)：环境变量模板（密钥走这里，不进 systemd 单元）
- [dsh-access-hub.service](dsh-access-hub.service)：systemd 单元
- [ubuntu.md](ubuntu.md)：长期规划（账号体系迁 Postgres、通配子域路由、Push 适配）

## 最小步骤

1. Ubuntu 22.04+ / Node ≥ 22
2. 取代码：`git archive HEAD:hub` 解压到 `/opt/dsh-access-hub`，或 `npm i -g @sunshine-star/dsh-access-hub`
3. 写 `/etc/dsh-access-hub/hub.env`（600），至少配 `HUB_PASSWORD`、`HUB_SECRET`、`HUB_DATA_DIR`
4. 装 systemd 单元 → `enable --now`（npm 全局安装时 `ExecStart` 指向 `/usr/local/lib/node_modules/@sunshine-star/dsh-access-hub/index.js`）
5. `certbot certonly --standalone -d <domain>` → `HUB_HTTP_PORT=443` + `HUB_TLS_CERT/KEY`
6. `curl https://<domain>/login` 返回 200；登录 `/account` 生成 connector token
7. DSH 设置 → DSH Access 填 hub 地址与 token

## 规划内容（未落）

- `caddy/`：`app.` 与 `*.` 站点配置（未来把 `/h/<hostId>` 拆成子域时）
- `frps/`：C 方案未落地时的单机隧道退路
- 备份、监控、证书到期检查的自动化脚本
