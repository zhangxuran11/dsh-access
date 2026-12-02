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
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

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
  DEFAULT_UNIT_PATH,
  installService,
  isRoot,
  renderUnit,
  uninstallService,
  UNIT_NAME,
} from './lib/service.js'

/** 包版本，`--version` 用。 */
export const VERSION = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
).version

/** 默认账户数据目录：当前工作目录下的 data/；生产用 HUB_DATA_DIR 指到绝对路径。 */
export const DEFAULT_DATA_DIR = './data'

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

const USAGE = `dsh-access-hub ${VERSION}

用法:
  dsh-access-hub [选项]
  npx -y dsh-access-hub [选项]
  sudo dsh-access-hub install-service [选项]     # 安装 systemd 服务并开机自启
  sudo dsh-access-hub uninstall-service [--purge]
  dsh-access-hub print-unit                      # 只打印 unit，不写文件

选项（也可以直接用同名环境变量）:
  --host <addr>           HUB_HOST，默认 0.0.0.0
  --port <port>           HUB_HTTP_PORT，默认 8787；生产可 443
  --data-dir <dir>        HUB_DATA_DIR，默认 ./data（生产建议绝对路径）
  --username <name>       HUB_USERNAME，引导账户，默认 admin
  --password <pass>       HUB_PASSWORD，仅首次启动创建账户时使用
  --register-code <code>  HUB_REGISTER_CODE，网页注册邀请码；空字符串关闭注册
  --tls-cert <path>       HUB_TLS_CERT，与 --tls-key 同时给才启用 HTTPS
  --tls-key <path>        HUB_TLS_KEY
  --tunnel-port <port>    HUB_TUNNEL_PORT，0 表示关闭裸 TCP 隧道
  --secret <hex>          HUB_SECRET，会话 cookie 签名密钥；不固定则重启掉登录
  -v, --version           打印版本
  -h, --help              打印帮助

install-service 额外选项:
  --user <name>           运行服务的用户，默认取 sudo 的调用者
  --unit-path <path>      unit 路径，默认 ${DEFAULT_UNIT_PATH}
  --env-path <path>       env 路径，默认 ${DEFAULT_ENV_PATH}
  --data-dir <dir>        默认 ${DEFAULT_SERVICE_DATA_DIR}
  --no-start             只 enable（开机自启），不现在启动
  --force                覆盖已存在的 unit/env
  --dry-run              只打印将写入的内容与命令

示例:
  dsh-access-hub --port 8787 --data-dir ./data --password change-me
  sudo dsh-access-hub install-service --port 443 \\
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
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const inline = eq === -1 ? undefined : arg.slice(eq + 1)
    if (flag === '-h' || flag === '--help') { help = true; continue }
    if (flag === '-v' || flag === '--version') { version = true; continue }
    const key = FLAG_ENV[flag]
    if (!key) throw new Error(`未知参数 ${flag}；用 --help 查看用法`)
    const value = inline ?? argv[++i]
    if (value === undefined) throw new Error(`${flag} 缺少值`)
    env[key] = value
  }
  return { env, help, version }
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
  const password = env.HUB_PASSWORD ?? DEFAULT_PASSWORD
  return {
    host: env.HUB_HOST || '0.0.0.0',
    httpPort: parsePort(env.HUB_HTTP_PORT, DEFAULT_HTTP_PORT, 'HUB_HTTP_PORT'),
    tunnelPort: readTunnelPort(env, Boolean(tls)),
    password,
    agentToken: env.HUB_AGENT_TOKEN ?? DEFAULT_AGENT_TOKEN,
    username: env.HUB_USERNAME || DEFAULT_USERNAME,
    registerCode: env.HUB_REGISTER_CODE ?? password,
    dataDir: env.HUB_DATA_DIR || DEFAULT_DATA_DIR,
    secret: secretConfigured ? Buffer.from(env.HUB_SECRET, 'utf8') : randomBytes(32),
    secretConfigured,
    tls,
  }
}

function displayHost(host) {
  return host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host
}

/** 解析 install-service / uninstall-service / print-unit 的参数。 */
export function parseServiceArgs(argv) {
  const opts = {}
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
      case '--force': opts.force = true; break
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
function runServiceCommand(command, argv) {
  const opts = parseServiceArgs(argv)
  if (opts.help) {
    process.stdout.write(USAGE)
    return 0
  }
  const entry = fileURLToPath(import.meta.url)
  const node = process.execPath
  const user = opts.user ?? process.env.SUDO_USER ?? (isRoot() ? undefined : userInfo().username)
  const dataDir = opts.dataDir ?? DEFAULT_SERVICE_DATA_DIR
  const port = opts.port ?? DEFAULT_HTTP_PORT
  const host = opts.host ?? '0.0.0.0'
  const unitPath = opts.unitPath ?? DEFAULT_UNIT_PATH
  const envPath = opts.envPath ?? DEFAULT_ENV_PATH

  if (command === 'print-unit') {
    process.stdout.write(renderUnit({ node, entry, user: user ?? 'dsh-access', envFile: envPath, dataDir, port }))
    return 0
  }
  if (command === 'uninstall-service') {
    uninstallService({ unitPath, envPath, purge: opts.purge === true, dryRun: opts.dryRun === true })
    return 0
  }

  if (!user) throw new Error('以 root 运行时需要 --user <运行服务的用户>')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`端口无效: ${opts.port}`)
  installService({
    node,
    entry,
    user,
    port,
    host,
    dataDir,
    username: opts.username,
    password: opts.password,
    secret: opts.secret,
    tlsCert: opts.tlsCert,
    tlsKey: opts.tlsKey,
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
  const hub = createHub({
    password: config.password,
    agentToken: config.agentToken,
    username: config.username,
    registerCode: config.registerCode,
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
  const visibleHost = displayHost(config.host)
  const wsScheme = ports.protocol === 'https' ? 'wss' : 'ws'
  console.log(`[hub] HTTP  监听 ${ports.protocol}://${visibleHost}:${ports.httpPort}（客户端登录/主机列表/代理）`)
  console.log(`[hub] agent 通道 ${wsScheme}://${visibleHost}:${ports.httpPort}/agent（connector 出站 WebSocket）`)
  console.log(`[hub] 账户  数据目录 ${config.dataDir}（accounts.json；注册邀请码${config.registerCode ? '已配置' : '未配置=注册关闭'}）`)
  if (ports.tunnelPort !== null) {
    console.log(`[hub] 隧道  监听 tcp://${visibleHost}:${ports.tunnelPort}（兼容本地测试，生产可不监听）`)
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

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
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
      main({ ...process.env, ...cli.env }).catch(error => {
        console.error(`[hub] 启动失败: ${error.stack ?? error.message}`)
        process.exit(1)
      })
    }
  } catch (error) {
    console.error(`[hub] ${error.message}`)
    process.exit(2)
  }
}
