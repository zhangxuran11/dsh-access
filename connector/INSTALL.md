# 安装 dsh-access-connector

connector 是一个标准 DSH bundle。安装 = 让目标 profile 的 `dsh.profile.bundles` 里多一行，
DSH 下次启动时加载它。**直接从 GitHub 仓库安装**是一等路径，tarball 只作为离线退路。

- 源码与 issue：<https://github.com/zhangxuran11/dsh-access>（monorepo）
- 安装用镜像：<https://github.com/zhangxuran11/dsh-access-connector>（subtree 生成，只读）

## 前置条件

| 项 | 要求 |
|---|---|
| DSH | `0.2.2-rc.5` 及以上（`engines.dsh` 是 `>=0.2.2-rc.5 <0.3.0`） |
| pnpm | 插件管理用 pnpm 执行安装；没有全局 pnpm 时用 DSH 自带的那份（脚本会自动找） |
| git | pnpm 解析 git spec 时会调用 git（`ls-remote`）；tarball 方式不需要 |
| profile | 建议用随附的 `web` 或 `desktop`；自定义名字首次初始化只含 `dsh-base` |

## 方式一：从 GitHub 安装（推荐）

```sh
dsh plugin --profile web add github:zhangxuran11/dsh-access-connector
```

- 独立镜像仓库，包在**仓库根**，所以不带 `#path:` 后缀。
- 公开仓库：不需要 SSH key、部署公钥或账号；但目标机要装 git（pnpm 11 解析 git spec 会先
  `git ls-remote`）。
- 安装后 profile 的 `package.json` 会记录这条 spec，`dsh.profile.bundles` 里出现
  `dsh-access-connector`；下次 `dsh --profile web` 启动时加载。
- **固定版本**（可复现）：把 commit / tag 拼在 `#` 后，不带 `&`，Windows 上也安全：

  ```sh
  dsh plugin --profile web add "github:zhangxuran11/dsh-access-connector#<commit>"
  ```

- **更新**：

  ```sh
  dsh plugin --profile web update dsh-access-connector
  ```

- **装未发布的最新代码**（monorepo 当前 `main`，需要 `#path:` 子目录语法）：

  ```sh
  dsh plugin --profile web add "github:zhangxuran11/dsh-access#path:/connector"
  ```

- **私有 fork**：把 spec 换成 `git+ssh://git@github.com/<owner>/<repo>.git`，
  或在任意 spec 下用 `--source` 覆盖。

## 方式二：安装脚本

脚本只做三件事：找 `dsh`、找 `pnpm`、装完读 profile 清单核对。

```sh
node connector/scripts/install.mjs --profile web
```

默认就是用上面的 GitHub spec（可用 `DSH_ACCESS_CONNECTOR_REPO` / `DSH_ACCESS_CONNECTOR_PATH` 覆盖）。
它还会：

1. 依次找 `--dsh`、PATH 里的 `dsh`、Windows 桌面端内置 CLI（Electron-as-node）；
2. 没有全局 pnpm 时，用 `~/.dsh/dsh-runtimes/*/dependencies/pnpm/bin/pnpm.cjs` 造临时 shim；
3. 执行 `dsh plugin --profile web add <spec>`；
4. 读 `$DSH_HOME/profiles/web/package.json` 核对依赖与 bundle 列表，输出 `installed: ...`。

常用参数：

| 参数 | 作用 |
|---|---|
| `--profile <name>` | 目标 profile，默认 `web` |
| `--ref <ref>` | 固定分支 / tag / commit |
| `--source <spec>` | 覆盖默认 spec（也可给 tarball URL、本地目录、包名） |
| `--home <dir>` | DSH home，默认 `$DSH_HOME` 或 `~/.dsh` |
| `--dsh <cmd>` | 指定 dsh 可执行文件 |
| `--check` | 只核对，不安装 |
| `--uninstall` | 从 profile 移除 |
| `--dry-run` | 只打印将要执行的命令 |

## 方式三：tarball（离线或目标机没有 git）

```sh
dsh plugin --profile web add https://xrzhang.online/downloads/dsh-access-connector-0.1.0.tgz
```

或把 `.tgz` `scp` 到目标机后：

```sh
dsh plugin --profile web add /path/to/dsh-access-connector-0.1.0.tgz
```

tarball 由 `npm pack` 生成，文件名带版本号；升级换新版本文件，不要原地覆盖同名包。

## 方式四：本地开发

改 connector 源码时用目录 link，不经过 git/tarball：

```powershell
$env:DSH_HOME = "E:\projects\dsh-access\.tmp\dsh-home-lead"
dsh access-dev --from-default-profile web --dump-config
dsh plugin --profile access-dev add E:\projects\dsh-access\connector
dsh --profile access-dev --port 57401 --no-open
```

`dsh plugin add <目录>` 记录成 `link:`，源码改动重启后生效。

## 升级

浮动的 `github:` spec 会被 pnpm 的 lockfile 钉在安装时的提交上，**再跑一次 `add` 通常不会拉新版本**
（输出 `Already up to date`，但锁文件里的 commit 没变）。按下面任一方式升级：

```sh
# 方式 A：让 pnpm 重新解析（推荐）
dsh plugin --profile web update dsh-access-connector

# 方式 B：装带版本 tag 的 spec，spec 变了必然重解析
dsh plugin --profile web add "github:zhangxuran11/dsh-access-connector#v0.1.3"
```

装完确认**实际落地的版本**（读的是 profile 里的包，不是脚本自带版本）：

```sh
node connector/scripts/install.mjs --profile web --check
# installed: dsh-access-connector@0.1.3 in profile "web" (spec: ...)
```

然后重启 `dsh web`：Host 插件代码不会热替换，运行中的进程仍执行旧模块。

如果 `update` 在你这一版 pnpm 上被拒绝（浮动 git spec 已有已知差异），用方式 B，或删掉 profile
`pnpm-lock.yaml` 里该依赖条目后重装。

## 卸载

```sh
node connector/scripts/install.mjs --profile web --uninstall --purge
```

`dsh plugin remove` 本身会把**包层面**清干净：依赖、`dsh.profile.bundles` 条目、`node_modules`
都会移除（实测：卸完 profile 仍能 `--dump-config`，里面没有任何 `dsh-access` 残留）。

但插件运行期写下的两样数据不属于包，卸载不会带走：

| 残留 | 位置 | 处理 |
|---|---|---|
| hub 配置 | `$DSH_PROFILE_DIR/dsh-access.hub.json`（没有 profile 目录时在 `~/.dsh/`） | `--purge` 删除 |
| hub token | 凭证库 `~/.dsh/.credentials.yaml` 里的 `DSH_ACCESS_AGENT_TOKEN` | 卸载前「断开并忘记」，或从设置 → 凭证删除 |

最干净的顺序：先在设置里点「断开并忘记」（同时删配置、清 token）→ 再 `--uninstall --purge`。
`--purge` 会提示凭证库里是否还留着 token，但不会去改凭证文件。

## 验证

- 脚本：`node connector/scripts/install.mjs --profile web --check`
- 清单：`$DSH_HOME/profiles/web/package.json` 的 `dependencies` 与 `dsh.profile.bundles`
- 界面：重启后在 **设置 → 插件** 看到 `dsh-access-connector`；详情页来自 `docs/DETAIL.md`

## 生效与启用

安装只让插件“进树”，**不会自动开监听**（connector 的默认策略）。重启 `dsh web` 后到
**设置 → DSH Access**：

- **Hub 服务器**：填主机、端口、显示名和 agent token，点「保存并连接」。token 只写不读，
  留空表示沿用已保存的 token；「断开并忘记」会同时删除配置和凭证。
- **客户端监听**：目前仍通过 `/dsh-access/{enable,disable}` 路由开启（面板只显示状态与指纹）。

## 仓库结构与发布

`connector/` 在 monorepo 里开发，`dsh-access-connector` 是 **subtree 发布镜像**，由
`scripts/release-connector.mjs` 生成（校验干净、跑测试、split、打 tag、推镜像），规则见
`docs/仓库结构.md` §3。镜像**只读**：不要直接在镜像仓库提交或合并 PR。

镜像仓库根就是包，所以安装 spec 不带 `#path:`。只有装 monorepo 未发布代码时才用：

```sh
dsh plugin --profile web add "github:zhangxuran11/dsh-access#path:/connector"
```

monorepo 根的 `package.json`（`private` + `workspaces: ["connector"]`）就是给这个 `#path:` 解析用的。

pnpm 11 对任何 git spec 都会调用 `git ls-remote`，所以目标机仍需 git；只有 tarball 方式完全不需要 git。

## 故障排除

| 现象 | 原因 / 处理 |
|---|---|
| `git: command not found` / `GIT_FETCHER_GIT_NOT_FOUND` | 目标机没装 git；改用 tarball，或先 `apt install git` |
| `Permission denied (publickey)` | 用了私有 fork 的 SSH spec；公共 GitHub 仓库不应出现，检查 spec 是否写成了 `git+ssh` |
| `pnpm: command not found` | 用方式二，脚本会用 DSH 自带的 pnpm；或 `npm i -g pnpm` |
| `ERR_PNPM_GIT_RESOLVE_FAILED` | 网络/凭据问题；确认 `git ls-remote https://github.com/zhangxuran11/dsh-access.git` 能跑通，或改用 tarball |
| 装完设置页没有面板 | 没用对应 profile 重启；或 `dsh.profile.bundles` 没有该条目（`--check` 看） |
| 安装报 engines 不匹配 | DSH 版本低于 `0.2.2-rc.5` 或高于 `0.3.0` |
| 自定义 profile 里没有 Web UI | 该 profile 首次初始化不含 `dsh-web-app`，用 `web`/`desktop` |
