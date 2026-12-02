/**
 * systemd 集成：生成并安装 `dsh-access-hub.service`。
 *
 * 只做显式调用（`dsh-access-hub install-service`），不在 npm postinstall 里偷偷
 * 写系统文件：安装包不等于征得“开机自启”的同意，而且卸载时 unit 会被留下。
 */
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'

/** 固定的 unit 名与默认路径。 */
export const UNIT_NAME = 'dsh-access-hub.service'
export const DEFAULT_UNIT_PATH = `/etc/systemd/system/${UNIT_NAME}`
export const DEFAULT_ENV_PATH = '/etc/dsh-access-hub/hub.env'
/** 服务数据目录的兜底值；能查到服务用户 home 时优先用 ~/.dsh-access-hub。 */
export const DEFAULT_SERVICE_DATA_DIR = '/var/lib/dsh-access-hub'

/**
 * 解析服务用户的数据目录：`~<user>/.dsh-access-hub`，查不到 home 时退回 /var/lib。
 * @param user - 运行服务的用户。
 * @returns 数据目录绝对路径。
 */
export function defaultServiceDataDir(user) {
  if (process.platform === 'win32') return DEFAULT_SERVICE_DATA_DIR
  const result = spawnSync('getent', ['passwd', user], { encoding: 'utf8' })
  if (result.status === 0) {
    const home = result.stdout.trim().split(':')[5]
    if (home) return join(home, '.dsh-access-hub')
  }
  return DEFAULT_SERVICE_DATA_DIR
}

/**
 * 生成 systemd unit 文本。
 * @param {object} options
 * @param {string} options.node - node 可执行文件绝对路径。
 * @param {string} options.entry - hub 入口 index.js 的绝对路径。
 * @param {string} options.user - 运行服务的用户。
 * @param {string} options.envFile - EnvironmentFile 路径。
 * @param {string} options.dataDir - 可写数据目录。
 * @param {number} options.port - 监听端口；小于 1024 时授予绑定特权端口的能力。
 * @returns {string}
 */
export function renderUnit({ node, entry, user, envFile, dataDir, port }) {
  const privileged = Number.isInteger(port) && port < 1024
  const capabilities = privileged
    ? 'AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n'
    : ''
  // 数据目录在用户 home 下时，ProtectHome=true 会把它变成不可访问，必须放开。
  const underHome = dataDir === '/root' || dataDir.startsWith('/root/') || dataDir.startsWith('/home/')
  const protectHome = underHome ? 'false' : 'true'
  return `[Unit]
Description=DSH Access Hub
Documentation=https://github.com/zhangxuran11/dsh-access/tree/main/hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${user}
Group=${user}
WorkingDirectory=${dirname(entry)}
EnvironmentFile=${envFile}
ExecStart=${node} ${entry}
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=${protectHome}
ReadWritePaths=${dataDir}
LimitNOFILE=65535
${capabilities}
[Install]
WantedBy=multi-user.target
`
}

/**
 * 生成 env 文件文本；不给密码时随机生成（只在这里出现一次，调用方负责打印）。
 * @param {object} options
 * @returns {string}
 */
export function renderEnv({ host = '0.0.0.0', port = 8787, dataDir, password, secret, username = 'admin', tlsCert, tlsKey }) {
  const lines = [
    '# 由 dsh-access-hub install-service 生成；权限 600',
    `HUB_HOST=${host}`,
    `HUB_HTTP_PORT=${port}`,
    `HUB_DATA_DIR=${dataDir}`,
    `HUB_USERNAME=${username}`,
    `HUB_PASSWORD=${password}`,
    'HUB_REGISTER_CODE=',
    `HUB_SECRET=${secret}`,
    'HUB_TUNNEL_PORT=0',
  ]
  if (tlsCert && tlsKey) {
    lines.push(`HUB_TLS_CERT=${tlsCert}`, `HUB_TLS_KEY=${tlsKey}`)
  } else {
    lines.push('# HUB_TLS_CERT=/etc/letsencrypt/live/<domain>/fullchain.pem')
    lines.push('# HUB_TLS_KEY=/etc/letsencrypt/live/<domain>/privkey.pem')
  }
  return `${lines.join('\n')}\n`
}

/** 运行命令；失败时抛出带 stderr 的错误。 */
function run(command, args, { dryRun = false, quiet = false } = {}) {
  if (dryRun) {
    if (!quiet) process.stdout.write(`  would run: ${command} ${args.join(' ')}\n`)
    return ''
  }
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error) throw new Error(`${command} 无法执行: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return result.stdout
}

/** 当前是否 root。 */
export function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0
}

/**
 * 安装并启用 systemd 服务。
 * @param {object} options
 * @param {string} options.node - node 路径。
 * @param {string} options.entry - hub 入口。
 * @param {string} options.user - 运行用户。
 * @param {number} options.port
 * @param {string} options.host
 * @param {string} options.dataDir
 * @param {string} [options.password] - 不传则随机生成并返回。
 * @param {string} [options.secret] - 不传则随机生成。
 * @param {string} [options.username]
 * @param {string} [options.tlsCert]
 * @param {string} [options.tlsKey]
 * @param {string} [options.unitPath]
 * @param {string} [options.envPath]
 * @param {boolean} [options.noStart] - 只 enable，不现在启动。
 * @param {boolean} [options.force] - 覆盖已有 unit/env。
 * @param {boolean} [options.dryRun]
 * @returns {{ unitPath: string, envPath: string, password?: string, enabled: boolean }}
 */
export function installService(options) {
  const {
    node, entry, user, port, host = '0.0.0.0', dataDir,
    username = 'admin', tlsCert, tlsKey,
    unitPath = DEFAULT_UNIT_PATH, envPath = DEFAULT_ENV_PATH,
    noStart = false, force = false, dryRun = false,
  } = options

  if (!dryRun && !isRoot()) {
    throw new Error('需要 root：用 sudo dsh-access-hub install-service')
  }
  if (!dryRun) {
    const probe = spawnSync('systemctl', ['--version'], { encoding: 'utf8' })
    if (probe.error || probe.status !== 0) throw new Error('这台机器没有可用的 systemd（systemctl）')
  }

  const password = options.password ?? randomBytes(12).toString('base64url')
  const secret = options.secret ?? randomBytes(32).toString('hex')
  const envExists = existsSync(envPath)
  const unitExists = existsSync(unitPath)
  if (!force && (envExists || unitExists)) {
    throw new Error(
      `${envExists ? envPath : unitPath} 已存在；确要覆盖加 --force（会保留数据目录）`,
    )
  }

  const unit = renderUnit({ node, entry, user, envFile: envPath, dataDir, port })
  const env = renderEnv({ host, port, dataDir, password, secret, username, tlsCert, tlsKey })

  process.stdout.write(`unit: ${unitPath}\nenv:  ${envPath}\nuser: ${user}\nport: ${port}\n`)
  if (dryRun) {
    process.stdout.write('\n--- unit ---\n' + unit + '\n--- env ---\n' + env)
    run('mkdir', ['-p', dirname(envPath), dataDir], { dryRun })
    run('systemctl', ['daemon-reload'], { dryRun })
    run('systemctl', ['enable', '--now', UNIT_NAME], { dryRun })
    return { unitPath, envPath, password, enabled: true }
  }

  mkdirSync(dirname(envPath), { recursive: true, mode: 0o700 })
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(envPath, env, { mode: 0o600 })
  chmodSync(envPath, 0o600)
  writeFileSync(unitPath, unit, { mode: 0o644 })

  // 让服务用户能写数据目录；用户不存在时保留 root 属主并提示。
  const chown = spawnSync('chown', ['-R', `${user}:${user}`, dataDir], { encoding: 'utf8' })
  if (chown.status !== 0) {
    process.stderr.write(`warning: chown ${user}:${user} ${dataDir} 失败，请手工调整属主\n`)
  }

  run('systemctl', ['daemon-reload'])
  run('systemctl', ['enable', ...(noStart ? [] : ['--now']), UNIT_NAME])
  const enabled = run('systemctl', ['is-enabled', UNIT_NAME]).trim() === 'enabled'
  const active = noStart ? 'inactive (--no-start)' : run('systemctl', ['is-active', UNIT_NAME]).trim()
  process.stdout.write(`\nenabled: ${enabled}\nactive:  ${active}\n`)
  process.stdout.write(`首次启动账户：${username} / ${password}\n（请立即保存；改密码需要直接改 accounts.json）\n`)
  return { unitPath, envPath, password, enabled }
}

/**
 * 停止、禁用并删除 unit；默认保留 env 与数据目录。
 * @param {object} options
 * @returns {{ unitPath: string, purged: boolean }}
 */
export function uninstallService({ unitPath = DEFAULT_UNIT_PATH, envPath = DEFAULT_ENV_PATH, purge = false, dryRun = false } = {}) {
  if (!dryRun && !isRoot()) throw new Error('需要 root：用 sudo dsh-access-hub uninstall-service')
  if (!existsSync(unitPath) && !dryRun) throw new Error(`${unitPath} 不存在`)
  run('systemctl', ['disable', '--now', UNIT_NAME], { dryRun, quiet: true })
  run('rm', ['-f', unitPath], { dryRun })
  run('systemctl', ['daemon-reload'], { dryRun })
  let purged = false
  if (purge) {
    if (existsSync(envPath)) {
      rmSync(envPath, { force: true })
      purged = true
    }
    try {
      run('rmdir', [dirname(envPath)], { dryRun, quiet: true })
    } catch {
      // 目录非空（还有别的东西）就保留。
    }
  }
  process.stdout.write(`已移除 ${unitPath}${purged ? `，并删除 ${envPath}` : '（env 与数据目录保留）'}\n`)
  return { unitPath, purged }
}

/** 读取已安装 unit 的 ExecStart，供 status 展示（不存在返回 null）。 */
export function readInstalledUnit(unitPath = DEFAULT_UNIT_PATH) {
  if (!existsSync(unitPath)) return null
  return readFileSync(unitPath, 'utf8')
}
