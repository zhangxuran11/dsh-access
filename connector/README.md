# dsh-access-connector（占位）

> 本目录是顶层 `dsh-access` 的脚手架占位，**尚未初始化 git**；计划中的独立仓库名为 `dsh-access-connector`。
> 接入真实仓库前，请删除本文件，或先 clone 内容再执行 `git submodule add`。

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

## 下一步

1. 建远程仓库 `dsh-access-connector`；
2. 删除本占位 README，接入为 submodule；
3. 按 M1 落 `package.json`、`cordis.patch.yml`、`index.js`、`client.js`、locale 与 `DETAIL.md`；
4. 先做 S1/S2（独立监听复用页面与 `/api`、鸿蒙证书校验）。
