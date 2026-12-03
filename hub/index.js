#!/usr/bin/env node
/**
 * hub 入口：读环境变量，启动客户端 HTTP(S) 服务与可选的 TCP 隧道。
 *
 * 目标形态（单进程，hub 直接终止 TLS）：
 *
 *   公网 443（https）
 *     ├─ /h/<hostId>/...   客户端（HTTP / upgrade 代理）
 *     └─ /agent            connector 的 WSS 通道
 *
 * 默认不再需要裸 TCP 端口；`HUB_TUNNEL_PORT=<port>` 可显式打开 TCP 隧道
 * （本地测试/兼容旧 connector），`HUB_TUNNEL_PORT=0` 表示明确关闭。
 * 协议见 contracts/v1/mux-mvp.md。
 */
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  accessSync, constants, mkdirSync, readFileSync, realpathSync, rmSync, statfsSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createHub,
  DEFAULT_AGENT_TOKEN,
  DEFAULT_HTTP_PORT,
  DEFAULT_PASSWORD,
  DEFAULT_TUNNEL_PORT,
  DEFAULT_USERNAME,
} from './lib/server.js'
import {
  DEFAULT_ENV_PATH,
  DEFAULT_SERVICE_DATA_DIR,
  DEFAULT_SERVICE_USER,
  DEFAULT_UNIT_PATH,
  ensureServiceCommand,
  ensureServiceUser,
  findServiceCommand,
  installService,
  installUserService,
  isRoot,
  primaryGroup,
  renderUnit,
  renderUserUnit,
  SERVICE_COMMAND,
  uninstallService,
  uninstallUserService,
  UNIT_NAME,
  USER_DATA_DIR,
  USER_ENV_PATH,
  USER_UNIT_PATH,
} from './lib/service.js'

/** 包版本，`--version` 用。 */
export const VERSION = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version

/** 默认账户数据目录：用户 home 下的 `.dsh-access-hub`；生产用 HUB_DATA_DIR 指到绝对路径。 */
export const DEFAULT_DATA_DIR = join(homedir(), '.dsh-access-hub')

/** tmpfs 的 statfs magic（Linux）。 */
const TMPFS_MAGIC = 0x01021994

/**
 * 校验数据目录：能创建、能写入；位于 tmpfs 只告警。
 *
 * 不可写必须启动失败（避免“能跑但写不进去”）；tmpfs 可能是用户有意选择
 * 或机器本身的布局，只提示“重启会丢数据”，不阻断启动。
 * @param dir - 数据目录。
 * @param options.allowTmpfs - 是否关闭 tmpfs 提示（HUB_ALLOW_TMPFS=1）。
 * @returns 数据目录路径。
 */
export function prepareDataDir(dir, { allowTmpfs = false } = {}) {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
    const probe = join(dir, `.hub-write-probe-${process.pid}`)
    writeFileSync(probe, 'ok', { mode: 0o600 })
    readFileSync(probe)
    rmSync(probe, { force: true })
  } catch (error) {
    throw new Error(
      `数据目录 ${dir} 不可写（${error.code ?? error.message}）；用 --data-dir 指定可写目录`,
    )
  }
  if (process.platform === 'linux' && !allowTmpfs) {
    let type
    try {
      type = statfsSync(dir).type
    } catch {
      type = undefined
    }
    if (type === TMPFS_MAGIC) {
      console.warn(
        `[hub] 警告：数据目录 ${dir} 位于 tmpfs（内存盘），重启后账户会丢失。`,
      )
      console.warn('[hub]       如为测试/容器可忽略；生产请换持久目录，或设 HUB_ALLOW_TMPFS=1 关闭提示')
    }
  }
  return dir
}

/** 命令行 → 环境变量的映射；环境变量仍然全部可用，命令行优先。 */
const FLAG_ENV = {
  '--host': 'HUB_HOST',
  '--port': 'HUB_HTTP_PORT',
  '--data-dir': 'HUB_DATA_DIR',
  '--username': 'HUB_USERNAME',
  '--password': 'HUB_PASSWORD',
  '--register-code': 'HUB_REGISTER_CODE',
  '--tls-cert': 'HUB_TLS_CERT',
  '--tls-key': 'HUB_TLS_KEY',
  '--tunnel-port': 'HUB_TUNNEL_PORT',
  '--secret': 'HUB_SECRET',
}

const USAGE = `dsh-access-hub ${VERSION} —— DSH Access 公网 hub

用法:
  dsh-access-hub [选项]                            前台手动运行
  sudo dsh-access-hub install-service [选项]        安装 systemd 服务并开机自启
  sudo dsh-access-hub uninstall-service [--purge]   停止并移除开机自启
  dsh-access-hub print-unit                        只打印 unit，不写文件

配置:
  命令行 --flag 优先；没给则读同名环境变量（HUB_*）。
  例如 --port 443 等价于 HUB_HTTP_PORT=443。

  --host <addr>            HUB_HOST，默认 0.0.0.0
  --port <port>            HUB_HTTP_PORT，默认 8787
  --data-dir <dir>         HUB_DATA_DIR，默认 ~/.dsh-access-hub
  --username <name>        HUB_USERNAME，引导账户，默认 admin
  --password <pass>        HUB_PASSWORD，仅首次启动建号时使用
  --register-code <code>   HUB_REGISTER_CODE，网页注册邀请码；默认关闭，给了才开启
  --open-register          开放网页注册，无需邀请码（HUB_OPEN_REGISTRATION=1）
  --secret <hex>           HUB_SECRET，会话 cookie 签名；不固定则重启掉登录
  --tunnel-port <port>     HUB_TUNNEL_PORT，0 关闭兼容用的裸 TCP 隧道
  -v, --version            打印版本
  -h, --help               打印帮助

HTTP 与 HTTPS:
  不指定证书                 → HTTP（明文）。默认 8787，本机/反代后使用。
  --tls-cert <pem> --tls-key <pem> → HTTPS，hub 自己终止 TLS（生产建议 443）。
  --https                  要求证书必须已给（命令行或环境变量），否则报错退出。
  --http                   强制明文，忽略环境里的证书；与 --tls-* 同时给会报错。
  只给证书或只给私钥         → 启动报错（不静默降级）。

开机自启:
  sudo dsh-access-hub install-service --port 443 \\
    --tls-cert /etc/letsencrypt/live/<domain>/fullchain.pem \\
    --tls-key  /etc/letsencrypt/live/<domain>/privkey.pem
  它会生成 /etc/dsh-access-hub/hub.env（644，随机密码与 HUB_SECRET；已存在则复用）、
  写 unit、systemctl enable --now，并打印首次登录账号密码。
  服务默认以专用系统用户 dsh-access 运行（不存在则 useradd 创建），数据目录属主同步。
  ExecStart 使用 dsh-access-hub 命令；PATH 里没有时会在 /usr/local/bin 生成包装脚本。

  默认装系统级（/etc/systemd/system，创建 dsh-access 用户，数据 /var/lib/dsh-access-hub）。
  非 root 时自动 sudo 提权；无 TTY 或无 sudo 时打印一条可复制的命令。
  想免 root 用 --user-level（~/.config/systemd/user，端口需 >=1024）。
    --register-code <code> 开启网页注册（写入 hub.env 的 HUB_REGISTER_CODE；空=关闭）
    --open-register        开放网页注册，无需邀请码（写入 HUB_OPEN_REGISTRATION=1）
    --user-level           用户级（~/.config/systemd/user，无需 sudo）
    --system               系统级（/etc/systemd/system，需要 root）
    --no-elevate           不提权，只打印 sudo 命令

  install-service 选项:
    --user <name>          运行服务的用户，默认 dsh-access（不存在则创建）
    --data-dir <dir>       默认 ${DEFAULT_SERVICE_DATA_DIR}
    --unit-path <path>     unit 路径，默认 ${DEFAULT_UNIT_PATH}
    --env-path <path>      env 路径，默认 ${DEFAULT_ENV_PATH}
    --https / --http       同上面的语义
    --no-start             只设开机自启，不现在启动
    --force                覆盖已存在的 unit/env（数据目录不动）
    --dry-run              只打印将写入的内容与命令

  卸载:
    sudo dsh-access-hub uninstall-service           停用并删 unit，保留 env 与数据
    sudo dsh-access-hub uninstall-service --purge   连 env 一起删（数据目录仍保留）

示例:
  # 本机明文试用
  dsh-access-hub --port 8787 --password change-me

  # 生产 HTTPS（hub 自己终止 TLS）
  dsh-access-hub --https --port 443 --data-dir /var/lib/dsh-access-hub \\
    --tls-cert /etc/letsencrypt/live/hub/fullchain.pem \\
    --tls-key /etc/letsencrypt/live/hub/privkey.pem
`

/**
 * 解析命令行参数；`--flag=value` 与 `--flag value` 都接受。
 * @param argv - 去掉 node 与脚本路径后的参数。
 * @returns {{ env: Record<string,string>, help: boolean, version: boolean }}
 */
export function parseCli(argv) {
  const env = {}
  let help = false
  let version = false
  let mode
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    if (flag === '-h' || flag === '--help') { help = true; continue }
    if (flag === '-v' || flag === '--version') { version = true; continue }
    if (flag === '--open-register') { env.HUB_OPEN_REGISTRATION = '1'; continue }
    if (flag === '--http' || flag === '--https') {
      if (mode !== undefined && mode !== flag.slice(2)) throw new Error('--http 与 --https 不能同时使用')
      mode = flag.slice(2)
      continue
    }
    const key = FLAG_ENV[flag]
    if (!key) throw new Error(`未知参数 ${flag}；用 --help 查看用法`)
    const value = inline ?? argv[++i]
    if (value === undefined) throw new Error(`${flag} 缺少值`)
    env[key] = value
  }
  return { env, help, version, mode }
}

/**
 * 应用 --http / --https 的显式意图。
 * @param env - 合并后的环境（process.env + 命令行）。
 * @param mode - 'http'、'https' 或 undefined。
 * @param cliEnv - 命令行提供的变量，用于检测冲突。
 * @returns 处理后的环境副本。
 */
export function applyTransportMode(env, mode, cliEnv = {}) {
  const merged = { ...env }
  if (mode === 'http') {
    if (cliEnv.HUB_TLS_CERT || cliEnv.HUB_TLS_KEY) {
      throw new Error('--http 不能与 --tls-cert/--tls-key 同时使用')
    }
    delete merged.HUB_TLS_CERT
    delete merged.HUB_TLS_KEY
    return merged
  }
  if (mode === 'https') {
    const cert = typeof merged.HUB_TLS_CERT === 'string' ? merged.HUB_TLS_CERT.trim() : ''
    const key = typeof merged.HUB_TLS_KEY === 'string' ? merged.HUB_TLS_KEY.trim() : ''
    if (!cert || !key) {
      throw new Error('--https 需要 --tls-cert 与 --tls-key（或 HUB_TLS_CERT / HUB_TLS_KEY）')
    }
  }
  return merged
}

function parsePort(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${name} 必须是 0-65535 的整数，当前值: ${raw}`)
  }
  return port
}

/** 读 PEM 证书与私钥；两个变量必须同时存在。 */
function readTls(env) {
  const certPath = typeof env.HUB_TLS_CERT === 'string' ? env.HUB_TLS_CERT.trim() : ''
  const keyPath = typeof env.HUB_TLS_KEY === 'string' ? env.HUB_TLS_KEY.trim() : ''
  if (!certPath && !keyPath) return null
  if (!certPath || !keyPath) {
    throw new Error('HUB_TLS_CERT 与 HUB_TLS_KEY 必须同时配置（只配置一个是误配）')
  }
  try {
    return {
      cert: readFileSync(certPath, 'utf8'),
      key: readFileSync(keyPath, 'utf8'),
      certPath,
      keyPath,
    }
  } catch (error) {
    throw new Error(`读取 TLS 证书/私钥失败: ${error.message}`)
  }
}

/**
 * 是否/在哪个端口监听 TCP 隧道。
 * - 未设置：启用 TLS 时不监听（生产只暴露 443）；否则沿用 8788（本地/兼容）。
 * - `0`：明确不监听。
 * - 其它整数：显式监听。
 */
function readTunnelPort(env, tlsEnabled) {
  const raw = env.HUB_TUNNEL_PORT
  if (raw === undefined || raw === '') return tlsEnabled ? null : DEFAULT_TUNNEL_PORT
  const port = parsePort(raw, DEFAULT_TUNNEL_PORT, 'HUB_TUNNEL_PORT')
  return port === 0 ? null : port
}

/** 从环境变量读配置；HUB_SECRET 未配置时生成临时密钥（不落日志）。 */
export function readConfig(env = process.env) {
  const secretConfigured = Boolean(env.HUB_SECRET)
  const tls = readTls(env)
  const passwordConfigured = typeof env.HUB_PASSWORD === 'string' && env.HUB_PASSWORD !== ''
  const password = passwordConfigured ? env.HUB_PASSWORD : DEFAULT_PASSWORD
  return {
    host: env.HUB_HOST || '0.0.0.0',
    httpPort: parsePort(env.HUB_HTTP_PORT, DEFAULT_HTTP_PORT, 'HUB_HTTP_PORT'),
    tunnelPort: readTunnelPort(env, Boolean(tls)),
    password,
    passwordConfigured,
    agentToken: env.HUB_AGENT_TOKEN ?? DEFAULT_AGENT_TOKEN,
    username: env.HUB_USERNAME || DEFAULT_USERNAME,
    registerCode: env.HUB_REGISTER_CODE ?? '',
    openRegistration: env.HUB_OPEN_REGISTRATION === '1',
    dataDir: env.HUB_DATA_DIR || DEFAULT_DATA_DIR,
    secret: secretConfigured ? Buffer.from(env.HUB_SECRET, 'utf8') : randomBytes(32),
    secretConfigured,
    tls,
  }
}


/** systemd ExecStart 参数转义（含空格时加引号）。 */
function execQuote(value) {
  const text = String(value)
  return /[\s"']/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

/** POSIX shell 转义，用于打印可复制的 sudo 命令。 */
function shellQuote(value) {
  const text = String(value)
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/**
 * 用 sudo 重新执行当前命令（交互式终端才会尝试，避免脚本里挂住）。
 * @param command - 子命令名。
 * @param argv - 子命令参数。
 * @param node - node 绝对路径。
 * @param entry - 入口绝对路径。
 * @returns 子进程退出码；无法提权返回 null。
 */
function elevate(command, argv, node, entry) {
  if (process.platform === 'win32') return null
  if (!process.stdin.isTTY) return null
  if (spawnSync('sudo', ['--version'], { stdio: 'ignore' }).status !== 0) return null
  const result = spawnSync('sudo', [node, entry, command, ...argv], { stdio: 'inherit' })
  return result.status ?? 1
}

/** 解析 install-service / uninstall-service / print-unit 的参数。 */
export function parseServiceArgs(argv) {  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    const value = () => {
      if (inline !== undefined) return inline
      const next = argv[++i]
      if (next === undefined) throw new Error(`${flag} 缺少值`)
      return next
    }
    switch (flag) {
      case '--port': opts.port = Number(value()); break
      case '--host': opts.host = value(); break
      case '--data-dir': opts.dataDir = value(); break
      case '--user': opts.user = value(); break
      case '--username': opts.username = value(); break
      case '--password': opts.password = value(); break
      case '--secret': opts.secret = value(); break
      case '--tls-cert': opts.tlsCert = value(); break
      case '--tls-key': opts.tlsKey = value(); break
      case '--unit-path': opts.unitPath = value(); break
      case '--env-path': opts.envPath = value(); break
      case '--no-start': opts.noStart = true; break
      case '--user-level': opts.userLevel = true; break
      case '--register-code': opts.registerCode = value(); break
      case '--open-register': opts.openRegister = true; break
      case '--system': opts.system = true; break
      case '--force': opts.force = true; break
      case '--no-elevate': opts.noElevate = true; break
      case '--http': case '--https': opts.mode = flag.slice(2); break
      case '--purge': opts.purge = true; break
      case '--dry-run': opts.dryRun = true; break
      case '-h': case '--help': opts.help = true; break
      default: throw new Error(`未知参数 ${flag}；用 --help 查看用法`)
    }
  }
  return opts
}

/**
 * 运行 systemd 管理子命令。
 * @param {'install-service'|'uninstall-service'|'print-unit'} command
 * @param {string[]} argv
 * @returns {number} 退出码。
 */
/** 需要 root 时：先尝试 sudo 提权，失败则打印可复制命令。 */
function elevateOrHint(command, argv, node, entry, opts) {
  if (opts.noElevate !== true) {
    const code = elevate(command, argv, node, entry)
    if (code !== null) return code
  }
  const quoted = argv.map(shellQuote).join(' ')
  console.error(`[hub] ${command} 需要 root。复制下面这条命令执行（绝对路径，不依赖 PATH）：`)
  console.error(`  sudo "${node}" "${entry}" ${command}${quoted ? ` ${quoted}` : ''}`)
  return 2
}

function runServiceCommand(command, argv) {
  const opts = parseServiceArgs(argv)
  if (opts.help) {
    process.stdout.write(USAGE)
    return 0
  }
  const entry = fileURLToPath(import.meta.url)
  const node = process.execPath
  const mode = opts.userLevel === true ? 'user' : 'system'
  const requestedUser = opts.user ?? DEFAULT_SERVICE_USER
  const dataDir = resolve(opts.dataDir ?? (mode === 'user' ? USER_DATA_DIR : DEFAULT_SERVICE_DATA_DIR))
  const port = opts.port ?? DEFAULT_HTTP_PORT
  const host = opts.host ?? '0.0.0.0'
  const unitPath = resolve(opts.unitPath ?? (mode === 'user' ? USER_UNIT_PATH : DEFAULT_UNIT_PATH))
  const envPath = resolve(opts.envPath ?? (mode === 'user' ? USER_ENV_PATH : DEFAULT_ENV_PATH))

  if (command === 'print-unit') {
    const serviceCommand = findServiceCommand() ?? `${execQuote(node)} ${execQuote(entry)}`
    if (mode === 'user') {
      process.stdout.write(renderUserUnit({ command: serviceCommand, envFile: envPath }))
    } else {
      process.stdout.write(renderUnit({
        command: serviceCommand,
        user: requestedUser,
        group: primaryGroup(requestedUser),
        envFile: envPath,
        dataDir,
        port,
      }))
    }
    return 0
  }

  if (command === 'uninstall-service') {
    if (mode === 'user') {
      uninstallUserService({ unitPath, envPath, purge: opts.purge === true, dryRun: opts.dryRun === true })
      return 0
    }
    if (!opts.dryRun && !isRoot()) return elevateOrHint('uninstall-service', argv, node, entry, opts)
    uninstallService({ unitPath, envPath, purge: opts.purge === true, dryRun: opts.dryRun === true })
    return 0
  }

  if (mode === 'system' && !opts.dryRun && !isRoot()) {
    return elevateOrHint('install-service', argv, node, entry, opts)
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口无效: ${opts.port}`)
  let tlsCert = opts.tlsCert
  let tlsKey = opts.tlsKey
  if (opts.mode === 'http') {
    if (tlsCert || tlsKey) throw new Error('--http 不能与 --tls-cert/--tls-key 同时使用')
    tlsCert = undefined
    tlsKey = undefined
  } else if (opts.mode === 'https') {
    if (!tlsCert || !tlsKey) throw new Error('--https 需要 --tls-cert 与 --tls-key')
  }

  if (mode === 'user') {
    const serviceCommand = findServiceCommand() ?? `${execQuote(node)} ${execQuote(entry)}`
    installUserService({
      command: serviceCommand,
      port,
      host,
      dataDir,
      username: opts.username,
      password: opts.password,
      secret: opts.secret,
      registerCode: opts.registerCode,
      openRegistration: opts.openRegister === true,
      tlsCert,
      tlsKey,
      unitPath,
      envPath,
      noStart: opts.noStart === true,
      force: opts.force === true,
      dryRun: opts.dryRun === true,
    })
    return 0
  }

  const user = opts.dryRun ? requestedUser : ensureServiceUser(requestedUser)
  const group = opts.dryRun ? requestedUser : primaryGroup(user)
  const resolved = opts.dryRun
    ? { command: findServiceCommand() ?? SERVICE_COMMAND, created: false }
    : ensureServiceCommand({ node, entry })
  if (resolved.created) {
    process.stdout.write(`已创建服务命令 ${resolved.command}（指向当前安装）\n`)
  } else if (resolved.updated) {
    process.stdout.write(`已刷新服务命令 ${resolved.command}（指向当前安装）\n`)
  }
  if (/^\/(home|root)\//.test(node) || /^\/(home|root)\//.test(entry)) {
    console.error('[hub] 警告：node 或入口位于 /home 下，服务用户 dsh-access 可能无法访问；')
    console.error('[hub]       建议用系统 node（apt install nodejs）或安装到 /usr/local 等系统路径')
  }
  installService({
    command: resolved.command,
    user,
    group,
    port,
    host,
    dataDir,
    username: opts.username,
    password: opts.password,
    secret: opts.secret,
    registerCode: opts.registerCode,
    openRegistration: opts.openRegister === true,
    tlsCert,
    tlsKey,
    unitPath,
    envPath,
    noStart: opts.noStart === true,
    force: opts.force === true,
    dryRun: opts.dryRun === true,
  })
  return 0
}
/** 内置子命令集合；其余参数走普通启动。 */
const SERVICE_COMMANDS = new Set(['install-service', 'uninstall-service', 'print-unit'])

export async function main(env = process.env) {
  const config = readConfig(env)
  prepareDataDir(config.dataDir, { allowTmpfs: env.HUB_ALLOW_TMPFS === '1' })
  if (!config.passwordConfigured) {
    console.warn('[hub] 警告：未配置 HUB_PASSWORD，首次建号将使用默认密码 dsh-dev（公开已知）')
    console.warn('[hub]       首次启动请用 --password 指定强密码；已有账户时该参数不生效')
  }
  const hub = createHub({
    password: config.password,
    agentToken: config.agentToken,
    username: config.username,
    registerCode: config.registerCode,
    openRegistration: config.openRegistration,
    dataDir: config.dataDir,
    secret: config.secret,
    tls: config.tls,
    log: message => console.log(message),
  })

  const ports = await hub.start({
    httpPort: config.httpPort,
    tunnelPort: config.tunnelPort,
    host: config.host,
  })
  const allInterfaces = config.host === '0.0.0.0' || config.host === '::'
  const localHost = allInterfaces ? '127.0.0.1' : config.host
  const wsScheme = ports.protocol === 'https' ? 'wss' : 'ws'
  if (allInterfaces) {
    console.log(`[hub] HTTP  监听 ${config.host}:${ports.httpPort}（所有网卡，${ports.protocol.toUpperCase()}；客户端登录/主机列表/代理）`)
    console.log(`[hub]       本机访问 ${ports.protocol}://${localHost}:${ports.httpPort}`)
  } else {
    console.log(`[hub] HTTP  监听 ${ports.protocol}://${config.host}:${ports.httpPort}（客户端登录/主机列表/代理）`)
  }
  console.log(`[hub] agent 通道 ${wsScheme}://${localHost}:${ports.httpPort}/agent（connector 出站 WebSocket）`)
  if (allInterfaces && ports.protocol === 'http') {
    console.warn('[hub] 警告：明文 HTTP 绑定在所有网卡，登录与 token 会明文传输；')
    console.warn('[hub]       仅本机/反代可加 --host 127.0.0.1，公网请启用 TLS')
  }
  const registration = config.openRegistration
    ? '开放（无需邀请码）'
    : config.registerCode
      ? '已配置（值不打印）'
      : '关闭（加 --open-register 或 --register-code 开启）'
  console.log(`[hub] 账户  数据目录 ${config.dataDir}（accounts.json；注册${registration}）`)
  if (ports.tunnelPort !== null) {
    console.log(`[hub] 隧道  监听 tcp://${localHost}:${ports.tunnelPort}（兼容本地测试，生产可不监听）`)
  } else {
    console.log('[hub] 隧道  未监听 TCP（agent 只走 /agent；HUB_TUNNEL_PORT=<port> 可显式开启）')
  }
  if (config.tls) {
    console.log(`[hub] TLS   已启用，由 hub 直接终止 TLS（cert=${config.tls.certPath}）`)
  }
  if (!config.secretConfigured) {
    console.log('[hub] 未配置 HUB_SECRET，已生成临时会话密钥；重启后需重新登录')
  }

  let closing = false
  const shutdown = async signal => {
    if (closing) return
    closing = true
    console.log(`[hub] 收到 ${signal}，正在关闭...`)
    const force = setTimeout(() => {
      console.error('[hub] 关闭超时，强制退出')
      process.exit(1)
    }, 5_000)
    force.unref()
    try {
      await hub.stop()
      console.log('[hub] 已退出')
      process.exit(0)
    } catch (error) {
      console.error(`[hub] 关闭失败: ${error.message}`)
      process.exit(1)
    }
  }

  process.once('SIGINT', () => void shutdown('SIGINT'))
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  return hub
}

/**
 * 是否作为入口脚本直接运行。
 *
 * npm 在 Linux/macOS 用符号链接安装 bin：`process.argv[1]` 是
 * `/usr/local/bin/dsh-access-hub`，而 `import.meta.url` 是解析后的真实路径。
 * 必须比较 realpath，否则 CLI 会静默退出（Windows 的 .cmd shim 调真实路径，
 * 所以这个问题只在 POSIX 上出现）。
 * @param argv1 - process.argv[1]。
 * @param moduleUrl - import.meta.url。
 * @returns 是否由本模块作为入口启动。
 */
export function isEntryPoint(argv1, moduleUrl) {
  if (!argv1) return false
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl))
  } catch {
    return false
  }
}

const isMain = isEntryPoint(process.argv[1], import.meta.url)
if (isMain) {
  try {
    const argv = process.argv.slice(2)
    if (SERVICE_COMMANDS.has(argv[0])) {
      process.exitCode = runServiceCommand(argv[0], argv.slice(1))
    } else {
      const cli = parseCli(argv)
      if (cli.help) {
        process.stdout.write(USAGE)
        process.exit(0)
      }
      if (cli.version) {
        process.stdout.write(`${VERSION}\n`)
        process.exit(0)
      }
      main(applyTransportMode({ ...process.env, ...cli.env }, cli.mode, cli.env)).catch(error => {
        console.error(`[hub] 启动失败: ${error.stack ?? error.message}`)
        process.exit(1)
      })
    }
  } catch (error) {
    console.error(`[hub] ${error.message}`)
    process.exit(2)
  }
}
