# 宿主自检（M0-5）

DSH 的 Web 服务器只接受**一个具体的本地地址**（拒绝 `0.0.0.0`/`::`，见实施计划 F1），所以接入入口必须自己挑一张网卡。挑错就会出现「扫码后手机连不上，但本机能开」——最常见的原因是选到了 VPN、Hyper-V 或容器的虚拟网卡。

`scripts/host-check.ps1` 就是给 M1 的网卡选择 UI 与二维码地址生成提供输入的只读自检。

## 用法

```powershell
# 执行策略受限时（默认 Restricted）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\host-check.ps1

# 机器可读，供插件调用
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\host-check.ps1 -Json

# 顺带检查是否有放行端口的入站规则（只读，需要管理员）
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\host-check.ps1 -Port 7443
```

退出码：`0` 至少有一个建议地址，`1` 没有候选地址。

## 输出字段

| 字段 | 含义 |
|---|---|
| `address` / `prefixLength` | 地址与掩码 |
| `adapterKind` | `physical` / `virtual`（按别名与描述匹配 VPN、VM、容器关键字） |
| `adapterState` | 网卡状态（`Up`/`Disconnected`/`unknown`） |
| `priority` | 1 = IPv4，2 = IPv6 `/64`，3 = IPv6 `/128`（隐私地址） |
| `recommended` | 非虚拟网卡且状态 `Up` |
| `excludedReason` | 排除原因，直接用于 UI 灰显文案 |
| `firewall` | `enabled` / `disabled` / `rule-found` / `no-rule` / `unknown` |

## 本机实测（2026-11-28，Windows 11）

```
[排除] 10.86.69.243/24   ZeroTier One (virtual, Up)      <- 虚拟网卡（VPN/VM/容器）
[排除] 172.25.96.1/20    vEthernet (Default Switch)      <- 虚拟网卡（VPN/VM/容器）
[建议] 192.168.1.9/24    WLAN (physical, Up)
[建议] 2409:8a00:...:9301/64   WLAN (physical, Up)
[建议] 2409:8a00:...:2cbb/128  WLAN (physical, Up)  · IPv6 隐私/临时地址
防火墙：unknown  需要管理员权限读取防火墙状态
```

这张机器正好是反面教材：三个「看起来可用」的地址里有两个是虚拟网卡。若照搬 PowerShell 默认排序，二维码很可能落到 `10.86.69.243`（ZeroTier），手机在另一个网络里必然连不上。

## M1 怎么用

1. 开关打开时跑一次自检，默认勾选 `priority` 最小且 `recommended` 的第一项。
2. 面板列出全部候选，虚拟网卡灰显并显示 `excludedReason`；用户可强制选择（例如有意走 ZeroTier/VPN）。
3. 二维码只写**当前选中**的地址；地址变化（换 Wi-Fi、插网线）时提示重新生成。
4. `firewall = no-rule` 时给出「首次监听会弹系统提示」的说明，不代用户改防火墙。

## 限制

- 无法判断 VPN 是否做了分流，也无法验证对端可达性；这是「建议」而不是「保证」。
- 防火墙状态需要管理员，读不到时统一给 `unknown`，不猜测。
- IPv6 是否可用取决于路由器与运营商；二维码默认仍以 IPv4 为主。
- 脚本只读：不改路由、不改防火墙、不监听端口。
