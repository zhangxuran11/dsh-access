# @sunshine-star/dsh-access-hub

DSH Access 的公网 hub：账号登录、主机登记，并按 `hostId` 把客户端流量转发到 connector 的出站
WebSocket。**单进程、零依赖**，账户存在一个 JSON 文件里。

- npm：<https://www.npmjs.com/package/@sunshine-star/dsh-access-hub>
- 源码：<https://github.com/zhangxuran11/dsh-access/tree/main/hub>
- 部署手册：[deploy/hub.md](../deploy/hub.md)

## 安装

需要 Node ≥ 22。三种方式任选：

```sh
# 1. 免安装试用
npx -y @sunshine-star/dsh-access-hub --port 8787 --password change-me

# 2. 全局安装
npm i -g @sunshine-star/dsh-access-hub
dsh-access-hub --help

# 3. 源码运行（本目录）
node index.js --port 8787
```

命令行参数与同名环境变量等价（`--port` ↔ `HUB_HTTP_PORT`），命令行优先：

```sh
dsh-access-hub --help      # 全部参数
dsh-access-hub --version
```

## 快速运行

```sh
# 本机试用：明文 8787，数据写到 ~/.dsh-access-hub，注册关闭
dsh-access-hub --port 8787 --password change-me --register-code= --tunnel-port 0

# 生产：hub 自己终止 TLS，公网只暴露 443
dsh-access-hub --https --port 443 \
  --tls-cert /etc/letsencrypt/live/<domain>/fullchain.pem \
  --tls-key /etc/letsencrypt/live/<domain>/privkey.pem \
  --data-dir /var/lib/dsh-access-hub \
  --secret "$(openssl rand -hex 32)" \
  --password '<首次建号密码>'
```

### HTTP 还是 HTTPS

| 参数 | 结果 |
|---|---|
| 不给证书 | **HTTP**（明文），默认 8787 |
| `--tls-cert` + `--tls-key` | **HTTPS**，hub 自己终止 TLS |
| `--https` | 断言必须已有证书（命令行或 `HUB_TLS_CERT`/`HUB_TLS_KEY`），否则报错退出 |
| `--http` | 强制明文，忽略环境里的证书 |
| 只给证书或只给私钥 | 启动报错，**不静默降级** |

### 数据目录检查

- **不可写**：启动时直接报错退出（不会留下“能跑但写不进去”的进程）。
- **位于 tmpfs**：只打印警告（重启会丢账户），不阻断；`HUB_ALLOW_TMPFS=1` 可关闭提示。
- `install-service` 还会**以服务用户身份**做一次写探测；探测失败直接中止安装，不写 unit、不 enable。

`--password` / `HUB_PASSWORD` 只在**首次启动**（`accounts.json` 不存在）时用来创建引导账户；
默认值 `dsh-dev` 是公开已知的，**首次启动务必用 `--password` 指定强密码**（`install-service`
会自动生成随机密码并打印）。已有账户时该参数不生效。
`--secret` / `HUB_SECRET` 不固定的话每次重启都要重新登录。

## 路由

```
https://<hub>/login /register /account /hosts    浏览器控制面（会话 cookie）
https://<hub>/api/login /api/me /api/hosts /api/tokens[/revoke]
https://<hub>/h/<hostId>/...                     客户端流量，按 hostId 转发到 connector
wss://<hub>/agent                                connector 出站 WebSocket（Bearer token）
```

## 环境变量与命令参数

| 参数 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `--host` | `HUB_HOST` | `0.0.0.0` | 监听地址 |
| `--port` | `HUB_HTTP_PORT` | `8787` | HTTP(S) 端口；生产可 443 |
| `--data-dir` | `HUB_DATA_DIR` | `~/.dsh-access-hub` | 账户数据目录（`accounts.json`），需可写 |
| `--username` | `HUB_USERNAME` | `admin` | 引导账户用户名 |
| `--password` | `HUB_PASSWORD` | `dsh-dev` | 引导账户密码（仅首次建号） |
| `--register-code` | `HUB_REGISTER_CODE` | 空（关闭） | 网页注册邀请码；给了才开启注册 |
| `--secret` | `HUB_SECRET` | 随机 | 会话 cookie 签名密钥；不固定则重启掉登录 |
| `--tls-cert` / `--tls-key` | `HUB_TLS_CERT` / `HUB_TLS_KEY` | 无 | 两个都给才启用 HTTPS；只给一个启动失败 |
| `--tunnel-port` | `HUB_TUNNEL_PORT` | 无 TLS 时 `8788`，有 TLS 不监听 | 兼容裸 TCP 隧道；`0` 明确关闭 |
| — | `HUB_AGENT_TOKEN` | `dev-agent-token` | 旧 connector 的全局 token；新 connector 用账户页生成的 token |

## 账户与连接 token

- `GET /register`：用户名 + 密码 + 邀请码注册，成功即登录。
- `GET /login` / `POST /api/login`：登录；旧 App 只发 `{ password }` 时回退到引导账户。
- `GET /account`：生成/撤销连接 token（**明文只显示一次**）。
- `GET /api/me`、`GET|POST /api/tokens`、`POST /api/tokens/revoke`。
- connector 用 `Authorization: Bearer dsh_...` 连 `/agent`，hub 按 sha256 找到账户并把 host 记在
  该账户名下；`/api/hosts` 只返回本账户主机，`/h/<hostId>/` 访问别人的主机返回 403。
- 数据文件 `<HUB_DATA_DIR>/accounts.json`：密码 scrypt（N=16384,r=8,p=1），token 只存 sha256，
  写入走临时文件 + rename。

## 接到 DSH

1. 浏览器登录 hub，进 `/account` 生成连接 token；
2. DSH 设置 → **DSH Access** → 填 hub 主机、端口 443、token，保存并连接；
3. hub 的 `/hosts` 里应看到该主机在线。

## 部署到服务器（systemd）

### 开机自启（默认系统级，自动提权）

```sh
npm i -g @sunshine-star/dsh-access-hub
dsh-access-hub install-service --port 443 \
  --tls-cert /etc/letsencrypt/live/<domain>/fullchain.pem \
  --tls-key /etc/letsencrypt/live/<domain>/privkey.pem
```

非 root 运行时会在交互式终端自动 `sudo` 提权；无 TTY 或无 sudo 时打印一条带绝对路径、
可直接复制的命令（不依赖 root 的 PATH）。它会：

- 创建专用系统用户 `dsh-access`（已存在则跳过），数据目录属主设为它
- 生成 `/etc/dsh-access-hub/hub.env`（644，随机初始密码与 `HUB_SECRET`；已存在则复用）
- 写 `/etc/systemd/system/dsh-access-hub.service`（`ExecStart` 用 `dsh-access-hub`；
  PATH 里没有时在 `/usr/local/bin/dsh-access-hub` 生成包装脚本）
- `systemctl daemon-reload && systemctl enable --now dsh-access-hub`
- 打印首次登录的账号/密码（只显示一次，请立即保存）

常用选项：

| 选项 | 说明 |
|---|---|
| `--system` | 系统级（默认）；需要 root，非 root 会自动提权 |
| `--user-level` | 用户级替代（`~/.config/systemd/user`，无需 sudo；端口需 ≥1024） |
| `--user <name>` | 仅系统级：运行服务的用户，默认 `dsh-access`（不存在时创建） |
| `--data-dir <dir>` | 数据目录；系统级默认 `/var/lib/dsh-access-hub`，用户级 `~/.local/share/dsh-access-hub` |
| `--host` / `--port` | 监听地址与端口，默认 `0.0.0.0` / `8787` |
| `--register-code <code>` | 用邀请码开启注册（写入 env 的 `HUB_REGISTER_CODE`） |
| `--open-register` | 直接开放注册，无需邀请码（`HUB_OPEN_REGISTRATION=1`） |
| `--unit-path` / `--env-path` | 覆盖 unit / env 路径 |
| `--no-start` | 只设开机自启，不现在启动 |
| `--force` | 覆盖已存在的 unit 与 env（默认复用已有 env；数据目录不动） |
| `--dry-run` | 只打印将要写入的内容与命令 |

移除：

```sh
sudo dsh-access-hub uninstall-service          # 停用并删 unit，保留 env 与数据
sudo dsh-access-hub uninstall-service --purge  # 连 env 一起删（数据目录仍保留）
```

> 默认不自动写 systemd——安装包不等于授权改系统服务，CI/容器里静默写入也会出问题。
> 需要安装即启用时显式设 `DSH_ACCESS_HUB_AUTO_SERVICE=1 sudo npm i -g ...`。

### 手工安装 / 源码部署

systemd 手工步骤、TLS 两种方案、防火墙、备份、升级回滚见 [deploy/hub.md](../deploy/hub.md)；
单元模板 [deploy/dsh-access-hub.service](../deploy/dsh-access-hub.service)、
环境模板 [deploy/hub.env.example](../deploy/hub.env.example)。

## 测试

```sh
npm test                 # node --test
node scripts/e2e-ws.mjs  # 真实 connector 走 ws/wss（含自签 TLS）
```

账户 + token 端到端（先起一个临时 data 目录）：

```sh
HUB_HTTP_PORT=18789 HUB_TUNNEL_PORT=0 HUB_PASSWORD=admin-pass \
HUB_REGISTER_CODE=invite-e2e HUB_DATA_DIR=$(mktemp -d) node index.js
E2E_BASE=http://127.0.0.1:18789 E2E_INVITE=invite-e2e node scripts/e2e-accounts.mjs
```

## 职责

账号登录、主机注册与目录、按 `hostId` 路由客户端流量、连接 token 签发与撤销、TLS 终止。

不负责：会话内容解析、agent loop、工具语义、审批策略、客户端 UI。

## 发布

```sh
npm version patch
npm publish
```

首次发布或新版本会先进入 npm 的 staged publishing（registry 出现 `0.0.0-stage` 占位版），
验证通过后真实版本才对外可见。

## 相关文档

- 部署：[deploy/hub.md](../deploy/hub.md)
- fleet 网关：[docs/fleet网关.md](../docs/fleet网关.md)
- 接口契约：[docs/接口契约.md](../docs/接口契约.md)
- 实施计划：[docs/实施计划.md](../docs/实施计划.md)

## 备案信息

当请求的 Host 为 `xrzhang.online` 或其子域时，登录/注册/主机/账户页底部会自动显示
“京ICP备2026086573号-1”，链接到 https://beian.miit.gov.cn/ ；其他域名不显示。
