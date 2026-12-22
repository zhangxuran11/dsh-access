/**
 * Host half of dsh-access-connector.
 *
 * M1：设备接入的完整模式——owner 面路由负责开关与配对，独立 HTTPS 监听把设备
 * 流量（页面 / `/api` / WS）转发给主监听。设备身份由本插件签发，owner 凭证只在
 * 本进程内使用，不落到设备侧（见 docs/实施计划.md M1「认证分层」与 D12）。
 */
import { createAccess } from './lib/access.js'
import { createAgentLink } from './lib/agent-link.js'
import { createApprovalBridge, DEFAULT_APPROVAL_TIMEOUT_MS } from './lib/approval-bridge.js'
import {
  credentialsAvailable,
  forgetHubConfig,
  readHubConfig,
  resolveHubToken,
  storeHubToken,
  writeHubConfig,
} from './lib/hub-config.js'

/** 依赖：没有主监听或 Connection 时，接入入口没有意义。 */
export const inject = ['webServer', 'connection']

const MAX_BODY_BYTES = 64 * 1024

/** 读一个 JSON 请求体；空体返回 {}。 */
async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 回一个 JSON 响应。 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/**
 * 只允许 owner 会话访问。
 * DSH 0.3+ 的 webServer 路由默认 auth: 'required'，鉴权由 webServer 完成并把
 * owner Peer 作为第三个参数传给 handler；DSH 0.2.x 没有 Peer 参数，仍用旧的
 * connection.requestRejection/admit 判断，并保留回环兜底。
 */
function isOwnerRequest(ctx, req, peer) {
  if (peer !== undefined && peer !== null) {
    const principal = peer.principal
    if (principal === undefined || principal === null) return false
    return principal.kind === 'owner'
  }
  const connection = ctx.connection ?? ctx.get?.('connection')
  if (connection?.requestRejection) {
    try {
      if (connection.requestRejection(req) === undefined) return true
    } catch {
      // 继续走下面的兼容兜底
    }
  } else if (connection?.admit) {
    try {
      const admission = connection.admit(req)
      if (admission && typeof admission === 'object' && !('rejection' in admission)) return true
    } catch {
      // 继续走下面的兼容兜底
    }
  }
  const headers = req.headers || {}
  if (String(headers['sec-fetch-site'] || '') === 'cross-site') return false
  const host = String(headers.host || '').toLowerCase()
  const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0]
  if (!(hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === 'dsh-app')) {
    return false
  }
  const origin = String(headers.origin || '')
  if (origin !== '' && origin !== 'dsh-app://app') {
    try {
      if (new URL(origin).hostname !== hostname) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * 审批等待时间：默认 120s；测试可用 `DSH_ACCESS_APPROVAL_TIMEOUT_MS` 缩短，
 * 不改默认值。非法值忽略。
 */
function approvalTimeoutFromEnv(env = process.env) {
  const raw = env.DSH_ACCESS_APPROVAL_TIMEOUT_MS
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return Math.floor(value)
}

export function apply(ctx) {
  const webServer = ctx.get?.('webServer')
  if (!webServer?.register) {
    ctx.get?.('logger')?.warn?.('[dsh-access] 没有主监听（webServer），接入入口不可用')
    return
  }

  const log = ctx.get?.('logger') ?? console
  /** 运行中的 profile 目录；优先于可能被父进程带进来的 DSH_PROFILE_DIR。 */
  const profileDir = () => {
    try {
      return ctx.get?.('profileContext')?.dir
    } catch {
      return undefined
    }
  }
  const access = createAccess(ctx, { log })
  const hubLink = createAgentLink(ctx, { log })
  const approvalTimeoutMs = approvalTimeoutFromEnv()
  const approvalBridge = createApprovalBridge({ log, timeoutMs: approvalTimeoutMs })
  const disposers = []
  let disposed = false
  /** 显式 disconnect 后，启动阶段尚未完成的自动连接必须作废。 */
  let linkEpoch = 0

  /**
   * 审批应答者：`approval/request` 是 waterfall 事件，监听器签名是
   * `(req, next) => Promise<ApprovalOutcome>`。`prepend: true` 让手机审批先于
   * Web UI 等兄弟应答者拿到请求；**有手机在轮询时**由本桥独占，否则延迟一小段
   * 后把 `next()` 交还给 Web UI，避免桌面端审批被永久吞掉。
   */
  disposers.push(ctx.on(
    'approval/request',
    (req, next) => approvalBridge.handle(req, next),
    { prepend: true },
  ))
  log.info?.(
    `[dsh-access] 审批桥已挂载（timeout=${approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS}ms）`,
  )

  /**
   * 按持久化配置自动连 hub。
   *
   * 只在 apply 阶段读一次，失败一律只记日志：agent-link 自己会指数退避重连，
   * 插件加载不能因为 hub 暂时不可达而失败。凭证服务可能比本插件晚挂载，
   * 这时用一个 effect 作用域的 inject 等它就绪后再试。
   */
  async function autoConnect() {
    const epoch = linkEpoch
    let saved
    try {
      saved = await readHubConfig({ log, profileDir: profileDir() })
    } catch (error) {
      log.warn?.('[dsh-access] 读取 hub 配置失败，跳过自动连接:', error)
      return
    }
    if (!saved || disposed || epoch !== linkEpoch) return

    let token
    try {
      token = (await resolveHubToken(ctx, saved, { log }))?.token
    } catch (error) {
      log.warn?.('[dsh-access] 读取 hub token 失败，跳过自动连接:', error)
      return
    }

    if (disposed || epoch !== linkEpoch) return

    if (!token) {
      if (!credentialsAvailable(ctx)) {
        log.info?.('[dsh-access] 凭证服务尚未就绪，等待挂载后重试 hub 自动连接')
        try {
          ctx.inject(['credentials'], () => { void autoConnect() })
        } catch (error) {
          log.warn?.('[dsh-access] 无法等待凭证服务，跳过 hub 自动连接:', error)
        }
        return
      }
      log.warn?.('[dsh-access] 已保存 hub 配置，但找不到 token；跳过自动连接')
      return
    }

    // 显式 connect 可能已经先一步建链；不要用同一份配置再顶掉它。
    const link = hubLink.status()
    if (link.connected || link.connecting) return

    try {
      const value = await hubLink.connect({
        host: saved.host,
        port: saved.port,
        token,
        name: saved.name,
        secure: saved.secure,
      })
      log.info?.(`[dsh-access] 按持久化配置自动连接 hub ${saved.host}:${saved.port}`)
      if (value?.lastError) {
        log.warn?.(`[dsh-access] hub 自动连接暂未建立（agent-link 会继续重连）: ${value.lastError}`)
      }
    } catch (error) {
      log.warn?.('[dsh-access] hub 自动连接失败（agent-link 会继续重连）:', error)
    }
  }

  /** 包一层：鉴权 → 处理 → 统一错误。 */
  const ownerRoute = (path, handler) => {
    disposers.push(webServer.register({
      kind: 'exact',
      path,
      handler: (req, res, peer) => {
        if (!isOwnerRequest(ctx, req, peer)) {
          sendJson(res, 401, { ok: false, error: '需要所有者会话' })
          return
        }
        void Promise.resolve()
          .then(() => handler(req, res))
          .catch(error => {
            log.error?.(`[dsh-access] ${path} 失败:`, error)
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
            else res.end()
          })
      },
    }))
  }

  ownerRoute('/dsh-access/status', async (req, res) => {
    const saved = await readHubConfig({ log, profileDir: profileDir() })
    const link = hubLink.status()
    sendJson(res, 200, {
      ok: true,
      value: {
        ...access.status(),
        hub: {
          ...link,
          configured: Boolean(saved),
          // 地址回显以持久化配置为准；没有配置时退回当前/最近一次隧道地址。
          // token 永远不出现在状态里。
          hub: saved ? `${saved.host}:${saved.port}` : link.hub,
          secure: saved?.secure ?? link.secure,
          // 设置面板用它回填表单；token 只报告是否存在，不返回值。
          config: saved
            ? {
              host: saved.host,
              port: saved.port,
              name: saved.name ?? null,
              secure: saved.secure ?? null,
              tokenInFile: saved.tokenInFile === true,
            }
            : null,
        },
      },
    })
  })

  ownerRoute('/dsh-access/hub/connect', async (req, res) => {
    const body = await readJson(req)
    const host = typeof body.host === 'string' ? body.host.trim() : ''
    const port = body.port
    if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
      sendJson(res, 400, { ok: false, error: '缺少有效的 host 或 port' })
      return
    }

    // 显式 connect 未带 token 时沿用已保存的 token，避免一次重连把凭证丢掉。
    const previous = await readHubConfig({ log, profileDir: profileDir() })
    const requestedToken = typeof body.token === 'string' ? body.token : ''
    const token = requestedToken !== ''
      ? requestedToken
      : ((await resolveHubToken(ctx, previous, { log }))?.token ?? '')
    // secure 显式优先；未提供时沿用上次持久化配置，再不行由端口（443）推断。
    const secure = typeof body.secure === 'boolean' ? body.secure : previous?.secure

    // 先落盘再连接：连接失败时 agent-link 会继续重连，配置与 token 必须已经
    // 就位，下一次 Host 启动才能自动挂上。
    const stored = await storeHubToken(ctx, token, { log })
    const saved = await writeHubConfig({
      host,
      port,
      name: typeof body.name === 'string' ? body.name : undefined,
      secure,
      token,
      tokenInFile: stored.tokenInFile,
    }, { profileDir: profileDir() })
    log.info?.(
      `[dsh-access] 已保存 hub 配置 ${saved.host}:${saved.port}`
      + `${saved.secure === true ? '（wss）' : ''}`
      + `${saved.tokenInFile ? '（token 降级写入配置文件）' : ''}`,
    )

    const value = await hubLink.connect({
      host: saved.host,
      port: saved.port,
      token,
      name: saved.name,
      secure: saved.secure,
    })
    sendJson(res, 200, { ok: true, value })
  })

  ownerRoute('/dsh-access/hub/disconnect', async (req, res) => {
    linkEpoch += 1
    const body = await readJson(req)
    const value = hubLink.disconnect()
    if (body.forget !== true) {
      sendJson(res, 200, { ok: true, value })
      return
    }
    const forgotten = await forgetHubConfig(ctx, { log, profileDir: profileDir() })
    log.info?.('[dsh-access] 已断开 hub，并删除持久化配置与 token')
    sendJson(res, 200, { ok: true, value: { ...value, forgot: true, ...forgotten } })
  })

  ownerRoute('/dsh-access/approvals', async (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: '只支持 GET' })
      return
    }
    // 有客户端在轮询 = 手机在看着，此时审批由本桥独占。
    approvalBridge.notePoll()
    const result = approvalBridge.httpList()
    sendJson(res, result.status, result.body)
  })

  ownerRoute('/dsh-access/approvals/decide', async (req, res) => {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '只支持 POST' })
      return
    }
    let body
    try {
      body = await readJson(req)
    } catch {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
      return
    }
    const result = approvalBridge.httpDecide(body)
    sendJson(res, result.status, result.body)
  })

  ownerRoute('/dsh-access/enable', async (req, res) => {
    const body = await readJson(req)
    const value = await access.start({
      port: Number.isInteger(body.port) ? body.port : undefined,
      bindAddress: typeof body.bindAddress === 'string' ? body.bindAddress : undefined,
    })
    sendJson(res, 200, { ok: true, value })
  })

  ownerRoute('/dsh-access/disable', async (req, res) => {
    const value = await access.stop()
    sendJson(res, 200, { ok: true, value })
  })

  ownerRoute('/dsh-access/pair/start', async (req, res) => {
    const body = await readJson(req)
    sendJson(res, 200, { ok: true, value: access.pairStart({ name: body.name }) })
  })

  ownerRoute('/dsh-access/devices/revoke', async (req, res) => {
    const body = await readJson(req)
    if (typeof body.id !== 'string') {
      sendJson(res, 400, { ok: false, error: '缺少设备 id' })
      return
    }
    sendJson(res, 200, { ok: true, value: access.revoke(body.id) })
  })

  ctx.effect(() => () => {
    disposed = true
    linkEpoch += 1
    // 先结算待决审批（fail closed），再摘监听器/路由。
    approvalBridge.dispose()
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { log.warn?.('[dsh-access] 路由释放失败:', error) }
    }
    hubLink.disconnect()
    void access.dispose()
  })

  // 不 await：hub 不可达/凭证还没就绪都不能阻塞插件加载。
  void autoConnect()

  log.info?.('[dsh-access] connector 已加载（默认关闭，监听未启动）')
}
