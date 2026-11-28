# dsh-access-windows（占位）

> 本目录是顶层 `dsh-access` 的脚手架占位，**尚未初始化 git**；计划中的独立仓库名为 `dsh-access-windows`。
> 接入真实仓库前，请删除本文件，或先 clone 内容再执行 `git submodule add`。

## 职责

Windows 10/11 桌面客户端（Tauri 2 + WebView2）：

- 系统浏览器登录 hub（PKCE + `dsh-access://` 回调）或设备码
- 主机列表、多主机 WebView2 profile
- 托盘、Windows Toast、深链聚焦
- 设备密钥（DPAPI / Credential Manager）、单实例、自动更新

## 不负责

hub 账号/票据、Host 侧认证、DSH 业务 API、审批裁决（页面内完成）。

## 相关文档

- Windows 客户端计划：[../../docs/windows客户端.md](../../docs/windows客户端.md)
- hub 部署（Ubuntu）：[../../deploy/ubuntu.md](../../deploy/ubuntu.md)
- 接口契约：[../../docs/接口契约.md](../../docs/接口契约.md)
- hub API：[../../contracts/v1/hub-api.yaml](../../contracts/v1/hub-api.yaml)
- 仓库结构：[../../docs/仓库结构.md](../../docs/仓库结构.md)

## 下一步

1. 建远程仓库 `dsh-access-windows`；
2. 删除本占位 README，接入为 submodule；
3. 先跑 W0：WebView2 + hub 登录 + 票据打开一台 Host + DPAPI 设备密钥；
4. 再按 W1–W4 做多主机、通知、签名打包与加固。
