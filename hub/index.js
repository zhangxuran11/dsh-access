#!/usr/bin/env node
/**
 * hub 入口：读环境变量，启动客户端 HTTP（8787）与 agent 隧道（8788）两个端口。
 * 协议见 contracts/v1/mux-mvp.md。
 */
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

import {
  createHub,
  DEFAULT_AGENT_TOKEN,
  DEFAULT_HTTP_PORT,
  DEFAULT_PASSWORD,
  DEFAULT_TUNNEL_PORT,
} from './lib/server.js'

function parsePort(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${name} 必须是 0-65535 的整数，当前值: ${raw}`)
  }
  return port
}

/** 从环境变量读配置；HUB_SECRET 未配置时生成临时密钥（不落日志）。 */
export function readConfig(env = process.env) {
  const secretConfigured = Boolean(env.HUB_SECRET)
  return {
    host: env.HUB_HOST || '0.0.0.0',
    httpPort: parsePort(env.HUB_HTTP_PORT, DEFAULT_HTTP_PORT, 'HUB_HTTP_PORT'),
    tunnelPort: parsePort(env.HUB_TUNNEL_PORT, DEFAULT_TUNNEL_PORT, 'HUB_TUNNEL_PORT'),
    password: env.HUB_PASSWORD ?? DEFAULT_PASSWORD,
    agentToken: env.HUB_AGENT_TOKEN ?? DEFAULT_AGENT_TOKEN,
    secret: secretConfigured ? Buffer.from(env.HUB_SECRET, 'utf8') : randomBytes(32),
    secretConfigured,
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
    secret: config.secret,
    log: message => console.log(message),
  })

  const ports = await hub.start({
    httpPort: config.httpPort,
    tunnelPort: config.tunnelPort,
    host: config.host,
  })
  const visibleHost = displayHost(config.host)
  console.log(`[hub] HTTP  监听 http://${visibleHost}:${ports.httpPort}（客户端登录/主机列表/代理）`)
  console.log(`[hub] 隧道  监听 tcp://${visibleHost}:${ports.tunnelPort}（agent 出站连接）`)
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
