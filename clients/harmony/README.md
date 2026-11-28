# DSH Access · HarmonyOS NEXT 客户端（ArkTS）

状态：**可编译骨架 + 两个真实页面**（登录页、主机列表页）。本轮验收 = 能产出 HAP；
**未在真机/模拟器上运行验证**（当前无设备，`hdc list targets` 为 `[Empty]`）。

- 应用名：`DSH Access`
- bundleName：`com.dsh.access`（占位）
- 目标：Mate 70 / HarmonyOS 7；本机 SDK 为 **HarmonyOS 26.0.0.105（API 26）**
- 纯原生 ArkUI，不嵌 WebView

---

## 1. 构建

### 1.1 命令

```powershell
cd E:\projects\dsh-access\clients\harmony
"C:\Program Files\Huawei\DevEco Studio\tools\hvigor\bin\hvigorw.bat" `
  --mode module -p product=default assembleHap --no-daemon
```

本机（无 DevEco IDE 进程）需要先补三个环境变量，`hvigorw.bat` 自己不会找：

```powershell
$env:NODE_HOME       = "C:\Program Files\Huawei\DevEco Studio\tools\node"
$env:DEVECO_SDK_HOME = "C:\Program Files\Huawei\DevEco Studio\sdk"
$env:JAVA_HOME       = "C:\Program Files\Huawei\DevEco Studio\jbr"   # PackageHap 需要 java
```

用 DevEco Studio 打开工程构建时，这些由 IDE 注入，无需手动设置。

### 1.2 产物

```
entry\build\default\outputs\default\entry-default-unsigned.hap
```

- 大小：**165,293 bytes**
- SHA-256：`23E01FC3B319081FDF604D35FA9A9DBF1E08D1F9482CDD325E7E4624B28E8E43`
- 无签名配置，产物是 **unsigned**（`SignHap` 跳过，日志 `WARN: No signingConfig found for product default`）
- 构建日志末尾：`BUILD SUCCESSFUL in 7 s 531 ms` / `33 tasks in total: 27 executed, 6 up-to-date`
  （删掉 `entry/build` 后的干净构建为 `BUILD SUCCESSFUL in 7 s 954 ms` / `32 executed`）

HAP 内已确认包含：

```
module.json
resources.index
resources/base/media/{app_icon,background,foreground,startIcon}.png
resources/base/media/layered_image.json
resources/base/profile/main_pages.json
resources/base/profile/network_config.json
ets/modules.abc
ets/sourceMaps.map
pack.info
pkgContextInfo.json
```

`module.json` 里可见：

```json
"requestPermissions": [{ "name": "ohos.permission.INTERNET" }],
"metadata": [{ "name": "ohos.network.security.config", "resource": "$profile:network_config" }]
```

以及 `"minAPIVersion": 260000026`、`"targetAPIVersion": 260000026`（API 26）。

### 1.3 本会话沙箱的额外绕过（重要，仅本机 CI 环境）

本会话的 Windows 沙箱**禁止创建 junction/symlink，也禁止子进程 `stdio: 'pipe'`（命名管道）**，
而 `hvigorw.bat` 默认会在 `%USERPROFILE%\.hvigor\project_caches\<hash>\workspace` 里用 junction
把 `tools\hvigor\hvigor`、`tools\hvigor\hvigor-ohos-plugin` 链进 workspace，随后用 `fork` 启动构建。
这两步在本机会直接 `EPERM`：

```
EPERM: operation not permitted, mkdir 'C:\Users\Administrator\.hvigor\project_caches\...\workspace\node_modules\@ohos'
EPERM: operation not permitted, symlink 'C:\Program Files\Huawei\DevEco Studio\tools\hvigor\hvigor'
       -> '...\workspace\node_modules\@ohos\hvigor'
```

为了在本会话里完成“能编译出 HAP”的验证，额外加了两项**环境级**绕过（不在工程文件里）：

```powershell
$env:HVIGOR_USER_HOME = "E:\projects\dsh-access\.tmp\hvigor-home"  # 沙箱可写目录
$env:NODE_OPTIONS     = "--require=E:/projects/dsh-access/.tmp/hvigor-nopipe.js"
```

`.tmp/hvigor-nopipe.js` 做三件事：`spawn`/`spawnSync` 的 `pipe` 改成 `inherit`；
`exec`/`execFile` 用改过的 `spawn` 重实现；`fs.symlink*` 失败时退化为 `fs.cpSync` 拷贝；
`fork` 改成无 IPC 的 `spawn`。

**正常装有 DevEco Studio 的 Windows 机器不需要这些**（用户目录可写、允许 junction）。
如果将来在无管理员权限的 CI 上构建，可以把这两个变量 + preload 一起带进流水线。

---

## 2. 工程结构

```
clients/harmony/
├─ build-profile.json5          # product default / compatibleSdkVersion "26.0.0" / runtimeOS HarmonyOS
├─ hvigorfile.ts                # appTasks
├─ oh-package.json5             # modelVersion 6.0.0，无第三方依赖
├─ hvigor/hvigor-config.json5   # modelVersion 6.0.0
├─ AppScope/
│  ├─ app.json5                 # bundleName com.dsh.access / label $string:app_name
│  └─ resources/base/
│     ├─ element/string.json    # app_name = "DSH Access"
│     └─ media/app_icon.png
└─ entry/
   ├─ build-profile.json5       # apiType stageMode
   ├─ hvigorfile.ts             # hapTasks
   ├─ oh-package.json5
   └─ src/main/
      ├─ module.json5           # entry / EntryAbility / INTERNET / metadata network_config
      ├─ ets/
      │  ├─ entryability/EntryAbility.ets   # loadContent('pages/Index')
      │  ├─ common/AppConfig.ets            # hub 地址常量（默认 http://192.168.1.9:8787）
      │  ├─ common/Session.ets              # 内存里的 hub_session
      │  ├─ services/HubApi.ets             # @kit.NetworkKit http：/login、/api/hosts
      │  └─ pages/
      │     ├─ Index.ets                    # 登录页
      │     └─ Hosts.ets                    # 主机列表页
      └─ resources/base/
         ├─ element/{string,color}.json
         ├─ media/{startIcon,background,foreground}.png + layered_image.json
         └─ profile/{main_pages,network_config}.json
```

### 用到的 DevEco 模板/参照（复制后改）

| 用途 | 路径 |
| --- | --- |
| 工程根骨架 | `plugins\openharmony\lib\templates\project\New Project\code template`（`build-profile.json5.ftl`、`hvigorfile.ts`、`oh-package.json5.ftl`、`AppScope\app.json5.ftl`） |
| entry 模块骨架 | `plugins\openharmony\lib\templates\module\New Module\code template`（`module.json5.ftl`） |
| UIAbility / 首页 | `plugins\openharmony\lib\templates\ability\Empty Ability\code template\src\stageMode`（`MainAbility_kit.ets.ftl`、`pages\Index.ets`） |
| 可直接编译的真实工程参照 | `plugins\codegenie-plugin\previewProject`（`entry\build-profile.json5`、`entry\src\main\module.json5`、`resources`） |
| 图标资源 | `previewProject\AppScope\resources\base\media\app_icon.png`、`previewProject\entry\src\main\resources\base\media\*` |

模板里的 `.ftl` 是 FreeMarker 模板，未直接使用；按模板结构落地成实际 JSON/ETS 文件。

---

## 3. 页面与行为

### 登录页 `pages/Index.ets`

- 一个密码输入框（`InputType.Password`）+ 登录按钮
- `POST {hub}/login`，`Content-Type: application/x-www-form-urlencoded`，body `password=...`
- `maxRedirects: 0`：hub 登录成功返回 `303 + Set-Cookie`，不跟随重定向才能拿到 `hub_session`
- 从 `HttpResponse.cookies` 里截取 `hub_session=...` 存入 `Session`（仅内存）
- 401 → 显示“密码不正确”；网络错误 → 显示具体错误

### 主机列表页 `pages/Hosts.ets`

- `GET {hub}/api/hosts`，带 `Cookie: hub_session=...`
- 列出 `name`、`hostId`、`connectedAt`
- 空列表 → **“没有在线主机”**
- 401 → 清会话、提示“登录已过期”，可回登录页
- 顶部“刷新 / 退出”

### hub 地址

`entry/src/main/ets/common/AppConfig.ets`：

```ts
static readonly DEFAULT_HUB_BASE_URL: string = 'http://192.168.1.9:8787';
```

运行期可用 `AppConfig.setHubBaseUrl()` 覆盖（未做设置页）。默认值即本机 LAN IP + hub 默认 HTTP 端口。

---

## 4. hub 侧接口

`hub/lib/server.js` 新增（未动既有 HTML 页面、`/login`、`/h/` 代理逻辑）：

```
GET /api/hosts
  - 需要 hub_session cookie
  - 200 {"hosts":[{"hostId":"...","name":"...","connectedAt":"..."}]}
  - 401 {"error":"unauthorized"}
  - 非 GET → 405 {"error":"method_not_allowed"} + Allow: GET
```

实际返回样例（本地起 hub + `hub/scripts/demo-agent.mjs` 连上一台 host 后实测）：

```json
{"hosts":[{"hostId":"mate70","name":"Mate 70 工作站","connectedAt":"2026-11-28T19:20:31.733Z"}]}
```

无主机时：

```json
{"hosts":[]}
```

现有 21 条 hub 测试仍全绿：

```
# tests 21
# pass 21
# fail 0
```

---

## 5. 明文 HTTP（cleartext）处理

当前 SDK 的 `module.json5` / `app.json5` **schema 里没有 cleartext 顶层字段**
（已核对 `sdk\default\openharmony\toolchains\modulecheck\{module,app}.json`，无 `cleartext*` / `network*` 键）。
HarmonyOS 从 **API 18** 起才会拦截明文 HTTP（错误码 `2300997 Cleartext traffic not permitted`），
放行方式是资源 profile + `metadata` 引用，本工程使用：

1. `entry/src/main/resources/base/profile/network_config.json`

```json
{
  "network-security-config": {
    "base-config": {
      "cleartextTrafficPermitted": true
    }
  }
}
```

2. `entry/src/main/module.json5`

```json5
"metadata": [
  { "name": "ohos.network.security.config", "resource": "$profile:network_config" }
]
```

3. 权限：`ohos.permission.INTERNET`（system_grant，无需动态申请）

已确认该文件被打进 HAP：`resources/base/profile/network_config.json`（78 B），
且 `module.json` 中 metadata `resourceId` 已解析成功。

> ⚠️ 未在设备上验证：没有设备，无法实测运行时是否真的放行。若装机后仍报 `2300997`，
> 优先排查 `metadata` 的 name 是否应为该 SDK 要求的其他值（不同文档/版本有差异），
> 再核对 `network-security-config` 的键名层级。

---

## 6. 当前范围 / 未做项

已做：

- 可编译的 stage 模型 HAP（API 26，phone/tablet/2in1）
- 登录（真 POST `/login`）+ 主机列表（真 GET `/api/hosts`）
- 明文 HTTP 配置、INTERNET 权限
- hub 侧 JSON 接口 + 401 鉴权

未做：

- **未装机验证**（无设备）；未做签名，产物 unsigned，装机需先配 signingConfig
- `hub_session` 只存内存：杀进程后要重新登录；未用 preferences/HUKS 持久化
- 无 TLS / 证书固定 / 指纹校验（当前是明文 HTTP，仅限内网调试）
- 未接 `/h/<hostId>/` 代理、无 ArkWeb、无扫码配对、无 Push、无深链
- 无主机地址设置页（只有常量 + setter）
- 无单元测试/UI 测试；没有深色模式/多语言适配（配色写死）
- 未验证 HarmonyOS 7 真机兼容性：HAP `minAPIVersion=260000026`，若 Mate 70 的
  HarmonyOS 7 实际 API < 26，需要下调 `build-profile.json5` 的 `compatibleSdkVersion`，
  并用对应 API 的 SDK 重新编译（当前只装了 26.0.0.105）。

## 7. 下一步

1. 连上 Mate 70（`hdc list targets` 能看到设备）后 `hdc install` 装机，实测登录 + 列表 + 明文 HTTP；
2. 用 `hdc shell param get const.ohos.apiversion` 确认设备 API 级别，必要时调整 `compatibleSdkVersion`；
3. 加签名配置（debug 证书）产 signed HAP；
4. 把 hub 地址做成设置页 + preferences 持久化，`hub_session` 也持久化；
5. 接 `/h/<hostId>/` 用 ArkWeb 打开主机页面（下一阶段）。
