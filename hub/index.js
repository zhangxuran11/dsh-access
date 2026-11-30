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
import { pathToFileURL } from 'node:url'

import {
  createHub,
  DEFAULT_AGENT_TOKEN,
  DEFAULT_HTTP_PORT,
  DEFAULT_PASSWORD,
  DEFAULT_TUNNEL_PORT,
  DEFAULT_USERNAME,
} from './lib/server.js'

/** 生产默认账户数据目录；测试/本地用 HUB_DATA_DIR 覆盖。 */
export const DEFAULT_DATA_DIR = '/opt/dsh-access-hub/data'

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

export async function main() {
  const config = readConfig()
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
  main().catch(error => {
    console.error(`[hub] 启动失败: ${error.stack ?? error.message}`)
    process.exit(1)
  })
}
