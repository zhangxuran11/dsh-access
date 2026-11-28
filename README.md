# dsh-access-connector（骨架）

> 本目录当前是 M0 骨架，**不是**最终形态：`docs/仓库结构.md` 规划它在远程仓库建好后作为 `connector/` 子模块接入。
> 拆分前先在顶层开发（`git subtree split -P connector` 可带历史迁出），拆分步骤见 `docs/仓库结构.md` §3、§7。

## 状态

| 项 | 状态 |
|---|---|
| 可安装 / 可卸载 | ✅ 已按 DSH bundle 规范搭好清单 |
| 设置面板 | ✅ `settings.section` 注册，显示「未启用」骨架态 |
| 独立客户端监听 | ⬜ M1 |
| 配对与设备凭证 | ⬜ M1 |
| 设备 Peer / 受限模式 | ⬜ M2 |
| 审批桥 / 推送 / 审计 | ⬜ M2–M4 |

## 文件

```
connector/
├─ package.json        # dsh.bundle.patch + dsh.client + exports + files + engines.dsh
├─ cordis.patch.yml    # 只 insert 一行插件，无 config
├─ index.js            # Host 半：M0 为空实现，M1 接监听/配对/设备
├─ client.js           # 浏览器半：settings.section 面板（手写 __ModuleLoader__）
├─ locale/{en,zh}.json # meta.title / meta.description / meta.detail
├─ docs/DETAIL.md      # 插件详情页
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

## 本地安装（隔离 profile，不碰桌面 GUI）

```powershell
$env:DSH_HOME = "E:\projects\dsh-access\.tmp\dsh-home-lead"
dsh access-dev --from-default-profile web --dump-config   # 建隔离 profile
dsh plugin --profile access-dev add E:\projects\dsh-access\connector
dsh --profile access-dev web --port 57401
```

打开 `http://127.0.0.1:57401` → 设置 → **DSH Access**，应看到「未启用」骨架面板。
