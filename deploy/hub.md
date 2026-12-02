# hub 部署（当前实现）

> 这篇对应 `hub/` 里**现在就能跑**的形态：单进程 Node、账户存 JSON 文件、无数据库、无 npm 依赖。
> [ubuntu.md](ubuntu.md) 是更远的规划（Postgres、通配子域、`/fleet/*`），**不要按它部署当前版本**。

## 1. 形态

```
公网 443 (https/wss) —— hub 自己终止 TLS
  ├─ /login /register /account /hosts      浏览器控制面（会话 cookie）
  ├─ /api/login /api/me /api/hosts /api/tokens[/revoke]
  ├─ /h/<hostId>/...                       客户端流量，按 hostId 转发到 connector
  ├─ /agent                                connector 出站 WebSocket（Bearer token）
  └─ /downloads/*                          静态分发（可选）
```

- 一个 Node 进程，一个端口；`HUB_TUNNEL_PORT` 只在无 TLS 的本地/兼容场景才需要。
- 数据：`<HUB_DATA_DIR>/accounts.json`（scrypt 密码哈希、sha256 token），原子写。
- Node ≥ 22，**没有依赖**：拷代码 + 配 systemd 就能跑，不需要 `pnpm install`。

## 2. 服务器

Ubuntu 22.04/24.04，公网 IPv4；1 vCPU / 1 GB 足够小规模使用（带宽是主要成本）。

```sh
# Node 22（NodeSource）；也可以像现网一样解压官方二进制到 /opt/node
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# 专用用户与目录
sudo useradd --system --home /opt/dsh-access-hub --shell /usr/sbin/nologin dsh-access
sudo mkdir -p /opt/dsh-access-hub /var/lib/dsh-access-hub /etc/dsh-access-hub
sudo chown -R dsh-access:dsh-access /opt/dsh-access-hub /var/lib/dsh-access-hub
sudo chmod 700 /etc/dsh-access-hub
```

## 3. 取代码

hub 在 monorepo 的 `hub/` 下，没有构建步骤。两种方式：

```sh
# A. 只导出 hub 目录再上传（推荐，最小）
git archive --format=tar.gz --prefix=hub/ -o hub.tgz HEAD:hub
scp hub.tgz <user>@<host>:/tmp/
ssh <user>@<host> 'sudo tar -xzf /tmp/hub.tgz -C /opt/dsh-access-hub --strip-components=1 \
  && sudo chown -R dsh-access:dsh-access /opt/dsh-access-hub'

# B. 服务器上直接 clone monorepo，WorkingDirectory 指向 <repo>/hub
```

### 3.1 npm 一键安装（可选）

hub 零依赖、打包 40 KB，适合发到 npm 后用一条命令安装：

```sh
# 免安装试用
npx -y @sunshine-star/dsh-access-hub --port 8787 --data-dir /tmp/hub-data --password change-me

# 全局安装（用户级 prefix 不需要 sudo；系统 prefix 才加）
npm i -g @sunshine-star/dsh-access-hub
dsh-access-hub --port 443 --data-dir /var/lib/dsh-access-hub \
  --tls-cert /etc/letsencrypt/live/<domain>/fullchain.pem \
  --tls-key /etc/letsencrypt/live/<domain>/privkey.pem \
  --password "<首次建号密码>"
```

包内只有 `index.js` 与 `lib/`（`files` 已限制），没有测试和脚本。
命令行参数与环境变量等价（`--port` ↔ `HUB_HTTP_PORT`），详见 `dsh-access-hub --help`。

发布（维护者，包名 `@sunshine-star/dsh-access-hub`，`publishConfig.access=public`）：

```sh
cd hub
npm publish              # 需先 npm login；首次发布会先出现 0.0.0-stage 占位版
npm view @sunshine-star/dsh-access-hub versions   # 等真实版本出现
```

> npm 的 **staged publishing**：新包首次发布后 registry 先公开一个空的 `0.0.0-stage` 占位版，
> 真实版本在 `validating` 阶段不可见；验证通过后自动发布（本次 0.1.0 约 3 分钟）。
> 需要延迟 2FA 可以用 npm ≥ 12 的 `npm stage publish`，之后 `npm stage approve <id>`；
> 注意 approve/reject 需要**账号级** 2FA，package-scoped 的 granular token 调用会返回 404。

`install-service` 生成的 unit 用 `dsh-access-hub` 命令作为 `ExecStart`（PATH 里没有时会生成
`/usr/local/bin/dsh-access-hub` 包装脚本）。手写 unit 时也可以直接指向 node 入口，例如：

```ini
ExecStart=/usr/bin/node /usr/local/lib/node_modules/@sunshine-star/dsh-access-hub/index.js
```

## 4. 配置

密钥不要写进 systemd 单元（现网 `dsh-access-hub.service` 里明文放着 `HUB_PASSWORD/HUB_SECRET`，建议迁走）。

```sh
sudo install -m 644 -o dsh-access -g dsh-access /dev/null /etc/dsh-access-hub/hub.env
sudo -u dsh-access sh -c 'cat > /etc/dsh-access-hub/hub.env' <<EOF
HUB_HOST=0.0.0.0
HUB_HTTP_PORT=443
HUB_USERNAME=admin
HUB_PASSWORD=$(openssl rand -base64 24)
HUB_REGISTER_CODE=
HUB_SECRET=$(openssl rand -hex 32)
HUB_DATA_DIR=/var/lib/dsh-access-hub
HUB_TUNNEL_PORT=0
HUB_TLS_CERT=/etc/letsencrypt/live/<domain>/fullchain.pem
HUB_TLS_KEY=/etc/letsencrypt/live/<domain>/privkey.pem
EOF
```

| 变量 | 说明 |
|---|---|
| `HUB_PASSWORD` / `HUB_USERNAME` | **仅首次启动**用来创建引导账户；之后改这里不会改账号 |
| `HUB_REGISTER_CODE` | 网页注册邀请码；留空 = 关闭注册（默认关闭） |
| `HUB_SECRET` | 会话 cookie 签名密钥；不固定的话每次重启都要重新登录 |
| `HUB_DATA_DIR` | `accounts.json` 所在目录，必须可写 |
| `HUB_TLS_CERT` / `HUB_TLS_KEY` | 两个都给才启用 HTTPS；只给一个会启动失败 |
| `HUB_TUNNEL_PORT` | 未设置时：无 TLS 监听 8788；有 TLS 不监听。`0` = 明确关闭 |
| `HUB_AGENT_TOKEN` | 旧 connector 的全局 token（绑定引导账户）；新 connector 用 `/account` 生成的 token |

完整示例见 [hub.env.example](hub.env.example)。

## 5. systemd 与开机自启

### 一条命令（npm 全局安装）

```sh
npm i -g @sunshine-star/dsh-access-hub
# 非 root 默认装用户级：~/.config/systemd/user，数据 ~/.local/share/dsh-access-hub
dsh-access-hub install-service --port 8080

# 端口 <1024（443）或要系统级：
sudo dsh-access-hub install-service --system --port 443 \
  --tls-cert /etc/letsencrypt/live/<domain>/fullchain.pem \
  --tls-key /etc/letsencrypt/live/<domain>/privkey.pem
```

用户级：`systemctl --user enable --now`，并用 `loginctl enable-linger $USER` 保证开机启动
（可能触发 polkit；失败会提示手动执行）。系统级：生成 env（644，随机密码 + `HUB_SECRET`；
已存在则复用）、写 unit、`enable --now`，以专用用户 `dsh-access` 运行，数据默认
`/var/lib/dsh-access-hub`。
安装时会以服务用户身份对数据目录做写探测：不可写直接中止；数据目录在 tmpfs 上只告警
（重启会丢账户，`HUB_ALLOW_TMPFS=1` 可关闭提示）。
`--dry-run` 先看内容；`--force` 覆盖已有 unit；`uninstall-service [--purge] [--system]` 移除。
安装时自动装服务：`DSH_ACCESS_HUB_AUTO_SERVICE=1 npm i -g @sunshine-star/dsh-access-hub`。

### 手工安装（源码部署或自定义路径）

安装 [dsh-access-hub.service](dsh-access-hub.service)：

```sh
sudo cp deploy/dsh-access-hub.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now dsh-access-hub
sudo journalctl -u dsh-access-hub -f
```

单元里 `AmbientCapabilities=CAP_NET_BIND_SERVICE` 让非 root 用户绑 443；用反代监听 8787 时删掉这两行。

### 开机自启

`enable --now` = **设开机自启** + **立即启动**。只做其中一件时：

```sh
sudo systemctl enable dsh-access-hub       # 开机自启（创建 multi-user.target.wants 链接）
sudo systemctl start dsh-access-hub        # 立刻启动
sudo systemctl is-enabled dsh-access-hub   # enabled / disabled
sudo systemctl is-active dsh-access-hub    # active / failed
sudo systemctl disable dsh-access-hub      # 取消开机自启（不停止当前进程）
```

两个机制互补：

- `[Install] WantedBy=multi-user.target` + `enable`：**机器重启**后自动拉起；
- `Restart=always` + `RestartSec=3`：**进程崩溃/被 OOM 杀掉**后 3 秒重拉。

改完 unit 或 `/etc/dsh-access-hub/hub.env` 后：

```sh
sudo systemctl daemon-reload      # 只有 unit 文件改了需要
sudo systemctl restart dsh-access-hub
systemctl is-enabled dsh-access-hub
```

开机日志：`journalctl -u dsh-access-hub -b`（本次启动）或 `--since today`。
端口被占导致起不来时，`Restart=always` 会每 3 秒重试，`journalctl` 里能看到 `EADDRINUSE`。

## 6. TLS：两种选一种

**A. hub 自己终止（单端口，推荐）**

```sh
sudo apt-get install -y certbot
sudo certbot certonly --standalone -d <domain> --agree-tos -m <email> --non-interactive
# 证书续期后 hub 需要重启才会重读文件（当前实现启动时读一次）
```

`HUB_HTTP_PORT=443` + 上面的证书两行。`certbot renew` 用 80 端口，不冲突。

规则（命令行与环境变量等价）：

| 配置 | 结果 |
|---|---|
| 不给证书 | HTTP（明文） |
| `--tls-cert` + `--tls-key`（或两个环境变量） | HTTPS，hub 自己终止 |
| `--https` | 断言必须已有证书，否则启动报错 |
| `--http` | 强制明文，忽略环境里的证书 |
| 只给证书或只给私钥 | 启动报错，不静默降级 |

**B. 反代终止 TLS**

hub 监听 `127.0.0.1:8787`、`HUB_TUNNEL_PORT=0`，由 Caddy/nginx 转发：

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_read_timeout 3600s;   # /agent 是长连接
}
```

反代必须保留 `Host` 并透传 WebSocket 升级，否则 `/agent` 和 `/h/` 的实时流会断。

## 7. 防火墙

```sh
sudo ufw default deny incoming
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow from <管理 IP> to any port 22 proto tcp
sudo ufw enable
```

## 8. 验证

```sh
# 控制面
curl -s -o /dev/null -w 'login=%{http_code}\n' https://<domain>/login          # 200
curl -s -c /tmp/jar -X POST -H 'content-type: application/json' \
  -d '{"username":"admin","password":"<HUB_PASSWORD>"}' https://<domain>/api/login
curl -s -b /tmp/jar https://<domain>/api/me
curl -s -b /tmp/jar https://<domain>/api/hosts

# /agent 只接受 WebSocket upgrade，普通 GET 应为 426
curl -s -o /dev/null -w 'agent=%{http_code}\n' https://<domain>/agent

# 账户文件已落盘
sudo ls -l /var/lib/dsh-access-hub/accounts.json
```

## 9. 接 connector

1. 浏览器打开 `https://<domain>/login` 登录 → `/account` → **生成连接 token**（明文只显示一次）。
2. DSH 设置 → **DSH Access** → Hub 服务器：主机 `<domain>`、端口 `443`、token 粘贴、传输选「自动」→ **保存并连接**。
3. 回到 `/hosts` 应看到该主机在线；客户端通过 `/h/<hostId>/` 访问。

旧 connector 也可以继续用 `HUB_AGENT_TOKEN`（全局 token，绑定引导账户）——新部署不建议。

## 10. 备份与恢复

只需要两样东西：

```sh
sudo tar -czf /var/backups/dsh-access-hub-$(date +%F).tgz \
  /var/lib/dsh-access-hub/accounts.json /etc/dsh-access-hub/hub.env
```

- `accounts.json`：账号、密码哈希、token 哈希。
- `hub.env`：**`HUB_SECRET` 丢了等于所有人掉登录**；`HUB_PASSWORD` 只在首次建号时用。
- TLS 证书由 certbot 管理，单独备份或重签即可。

恢复：放回两个文件 → `systemctl restart`。

## 11. 升级与回滚

```sh
sudo cp /var/lib/dsh-access-hub/accounts.json /var/backups/hub-$(date +%s).json
sudo rm -rf /opt/dsh-access-hub/*.js /opt/dsh-access-hub/lib
sudo tar -xzf /tmp/hub.tgz -C /opt/dsh-access-hub --strip-components=1
sudo systemctl restart dsh-access-hub
curl -s -o /dev/null -w '%{http_code}\n' https://<domain>/login
```

回滚 = 换回上一份代码 + 备份的 `accounts.json`，重启。当前 `accounts.json` 没有迁移机制，结构变了要手工处理。

## 12. 常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 443 起不来 `EACCES` | 没加 `AmbientCapabilities=CAP_NET_BIND_SERVICE`，或端口被占（`ss -lntp`） |
| 每次重启都要重新登录 | `HUB_SECRET` 没固定（未配置时每次启动随机生成） |
| 注册被拒 | `HUB_REGISTER_CODE` 为空 = 关闭注册 |
| `/h/<hostId>` 403 | 该 host 不属于当前 token 的账户 |
| `/agent` 连不上 | 反代没透传 Upgrade，或 token 不对 |
| TLS 启动失败 | 只配了 cert/key 之一，或路径不可读（`dsh-access` 用户要有读权限） |
| connector 显示「已配置，未连接」 | hub 地址/端口/token 错，或防火墙没放行 443；设置页会显示 `lastError` |

## 13. 与现网部署的差异

现网（`xrzhang.online`）用的是：`/opt/dsh-access-hub` + `/opt/node` + systemd 用户 `ubuntu` + `/opt/tls/*` 证书 + 443。
按本文迁移时优先做两件事：

1. 把 systemd 单元里的明文密钥搬到 `/etc/dsh-access-hub/hub.env`（644）；
2. 把 `/opt/tls` 换成 certbot 管理（续期不会因文件权限失败）。
