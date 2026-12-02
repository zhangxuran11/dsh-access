# dsh-access-connector

> 发布镜像：[zhangxuran11/dsh-access-connector](https://github.com/zhangxuran11/dsh-access-connector)（由本目录 subtree 生成，**请勿直接改镜像**）。
> 源码、issue 与安装文档在 monorepo：[zhangxuran11/dsh-access](https://github.com/zhangxuran11/dsh-access)。发布流程见 `docs/仓库结构.md` §3。

## 状态

| 项 | 状态 |
|---|---|
| 可安装 / 可卸载 | ✅ 已按 DSH bundle 规范搭好清单 |
| 设置面板 | ✅ 监听 / hub 状态 + hub 地址、端口、显示名与 token 配置；监听开关与配对仍走路由 |
| 独立 HTTPS 监听 | ✅ 自签证书、默认关闭、可启停（`/dsh-access/{enable,disable}`） |
| 一次性码配对 | ✅ 8 位码、120s、3 次；配对即签发设备 cookie |
| 代理复用页面 / `/api` / WS | ✅ 保留 Host，注入 owner 会话（设备拿不到 owner 凭证） |
| 设备撤销 | ✅ 即时生效（删记录即 401），不依赖 Connection 重启 |
| 设备记录持久化 | ⬜ 当前在内存，重启需重新配对 |
| 两档权限 / 受限模式 | ⬜ M2（路径 B，见 D12） |
| 审批桥（手机 HTTP 轮询） | ✅ `/dsh-access/approvals` 查询、`/decide` 作答；超时/停用 fail closed |
| 推送 / 审计 | ⬜ M2–M4 |

## 文件

```
connector/
├─ package.json        # dsh.bundle.patch + dsh.client + exports + files + engines.dsh
├─ cordis.patch.yml    # 只 insert 一行插件，无 config
├─ index.js            # Host 半：owner 面路由（状态/开关/配对/撤销/审批）
├─ lib/access.js       # 监听、配对、设备 cookie、代理与 WS upgrade
├─ lib/approval-bridge.js # 审批挂起/作答：approval/request → 手机 HTTP 轮询
├─ lib/selfsigned.js   # 零依赖自签 X.509（node:crypto 手工 DER）
├─ client.js           # 浏览器半：settings.section 面板（手写 __ModuleLoader__）
├─ locale/{en,zh}.json # meta.title / meta.description / meta.detail
├─ docs/DETAIL.md      # 插件详情页
├─ docs/HOST-CHECK.md  # 宿主自检说明
├─ INSTALL.md          # 安装 / 升级 / 卸载
├─ scripts/install.mjs # 安装脚本：定位 dsh/pnpm、安装并核对清单
├─ scripts/host-check.ps1  # 多网卡/防火墙/IPv6 自检
├─ scripts/m1-smoke.mjs    # M1 端到端冒烟（10 项）
└─ icon.svg
```

## 职责

DSH bundle（Host 插件），把一台 DSH 安全地暴露给客户端：

- 自建客户端监听（HTTPS、证书热替换、默认关闭）
- 二维码/一次性码配对，设备凭证签发与撤销
- LAN 直连优先
- fleet 模式下与 hub 维持一条出站连接，按 `hostId` 接收客户端流量
- 审批通知桥与审计

## 不负责

账号、主机目录、公网 edge 路由、客户端 UI、agent loop、工具语义与审批策略。

## 相关文档

- 实施计划：[../docs/实施计划.md](../docs/实施计划.md)
- 接口契约：[../docs/接口契约.md](../docs/接口契约.md)
- fleet 网关：[../docs/fleet网关.md](../docs/fleet网关.md)
- 仓库结构：[../docs/仓库结构.md](../docs/仓库结构.md)

## 安装

正式安装见 [INSTALL.md](INSTALL.md)，推荐直接从仓库装：

```sh
# 一行装（公开镜像仓库，无需凭据；目标机需要 git）
dsh plugin --profile web add github:zhangxuran11/dsh-access-connector

# 脚本装（自动定位 dsh / pnpm，装完核对 profile 清单）
node connector/scripts/install.mjs --profile web
```

离线或目标机没有 git 时用 tarball，见 INSTALL.md 方式三。

本地开发用目录 link（隔离 profile，不碰桌面 GUI）：

```powershell
$env:DSH_HOME = "E:\projects\dsh-access\.tmp\dsh-home-lead"
dsh access-dev --from-default-profile web --dump-config   # 建隔离 profile
dsh plugin --profile access-dev add E:\projects\dsh-access\connector
dsh --profile access-dev --port 57401 --no-open
```

## M1 冒烟测试

宿主起来后（终端会打印 `?token=…`）：

```powershell
node connector/scripts/m1-smoke.mjs "http://127.0.0.1:57401/?token=…"
```

覆盖 10 项：owner 登录、开监听、生成配对码、设备配对、设备打开页面、设备调 `/api`、设备建 WS（101）、未配对被拒（401）、撤销即时生效、关监听。当前实测 **10/10 通过**。

已知限制：设备记录只在内存（重启失效）；远程 authority（非 loopback）还没合并进 `connection.trustedHosts`，所以现在只在 127.0.0.1 上验证过。
