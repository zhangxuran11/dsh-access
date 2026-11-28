# dsh-access-harmony（占位）

> 本目录是顶层 `dsh-access` 的脚手架占位，**尚未初始化 git**；计划中的独立仓库名为 `dsh-access-harmony`。
> 接入真实仓库前，请删除本文件，或先 clone 内容再执行 `git submodule add`。

## 职责

鸿蒙客户端（HarmonyOS NEXT 先行）：

- 账号登录、主机列表、选主机
- 设备密钥（HUKS）与票据
- ArkWeb 壳加载客户端页面，SSL 指纹校验
- 原生审批卡（受限模式）
- Scan Kit 扫码配对
- Push Kit 通知与深链
- 后台/前台切换与弱网重连

## 不负责

host 侧监听、设备凭证签发、hub 路由、DSH 业务 API。

## 相关文档

- 鸿蒙适配：[../../docs/鸿蒙适配.md](../../docs/鸿蒙适配.md)
- 接口契约：[../../docs/接口契约.md](../../docs/接口契约.md)
- fleet 网关：[../../docs/fleet网关.md](../../docs/fleet网关.md)
- 仓库结构：[../../docs/仓库结构.md](../../docs/仓库结构.md)

## 下一步

1. 建远程仓库 `dsh-access-harmony`；
2. 删除本占位 README，接入为 submodule；
3. 先做 S2（ArkWeb 自签 + 指纹）、S9（Debug 签名侧载）；
4. 再接入账号登录与主机列表。
