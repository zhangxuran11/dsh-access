# dsh-access-hub（占位）

> 本目录是顶层 `dsh-access` 的脚手架占位，**尚未初始化 git**；计划中的独立仓库名为 `dsh-access-hub`。
> 接入真实仓库前，请删除本文件，或先 clone 内容再执行 `git submodule add`。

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
