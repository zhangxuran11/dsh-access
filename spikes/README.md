# spikes

M0 可行性验证的现场记录。每个 spike 一个目录，结论写在各自的 `RESULT.md`，`docs/实施计划.md` §10 只保留摘要与判定。

| 目录 | 问题 | 结论 |
|---|---|---|
| `s1/` | 插件自建第二监听能否复用主监听的页面与 `/api` | 代理路径通过；共享通道部分通过，见 [s1/RESULT.md](s1/RESULT.md) |
| `s3/` | 非 owner 设备 Peer + 两档策略够不够用 | 见 [s3/RESULT.md](s3/RESULT.md) |

## 隔离规则

所有 spike 都在工作区内隔离运行，不碰用户正在使用的 desktop profile：

```powershell
$env:DSH_HOME = "E:\projects\dsh-access\.tmp\dsh-home-<name>"
dsh <profile> --from-default-profile web --dump-config
dsh plugin --profile <profile> add <bundle 绝对路径>
dsh --profile <profile> --port <57xxx> --no-open
```

- 端口段：S1 用 57410–57419，S3 用 57420–57429。
- 只写本目录与对应 DSH_HOME；结束后 kill 后台进程，确认端口释放。
- 运行态凭证（token、cookie、`runtime.json`）、派生的 index HTML 与 `dump-config.yml` **不入库**，见 `.gitignore`。

## 为什么保留源码

`bundle/` 是可复现实验的最小插件；`RESULT.md` 的每条结论都能靠它加对应请求重跑。M1/M2 实现时优先从这里抄已验证的桥接与代理写法，而不是照文档重写。
