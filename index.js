/**
 * Host half of dsh-access-connector.
 *
 * M1：设备接入的完整模式——owner 面路由负责开关与配对，独立 HTTPS 监听把设备
 * 流量（页面 / `/api` / WS）转发给主监听。设备身份由本插件签发，owner 凭证只在
 * 本进程内使用，不落到设备侧（见 docs/实施计划.md M1「认证分层」与 D12）。
 */
import { createAccess } from './lib/access.js'
import { createAgentLink } from './lib/agent-link.js'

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

/** 只允许 owner 会话访问；连接不可用时一律拒绝。 */
function isOwnerRequest(ctx, req) {
  const connection = ctx.get?.('connection')
  if (!connection?.requestRejection) return false
  return connection.requestRejection({ headers: req.headers }) === undefined
}

export function apply(ctx) {
  const webServer = ctx.get?.('webServer')
  if (!webServer?.register) {
    ctx.get?.('logger')?.warn?.('[dsh-access] 没有主监听（webServer），接入入口不可用')
    return
  }

  const log = ctx.get?.('logger') ?? console
  const access = createAccess(ctx, { log })
  const hubLink = createAgentLink(ctx, { log })
  const disposers = []

  /** 包一层：鉴权 → 处理 → 统一错误。 */
  const ownerRoute = (path, handler) => {
    disposers.push(webServer.register({
      kind: 'exact',
      path,
      handler: (req, res) => {
        if (!isOwnerRequest(ctx, req)) {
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

  ownerRoute('/dsh-access/status', (req, res) => {
    sendJson(res, 200, { ok: true, value: { ...access.status(), hub: hubLink.status() } })
  })

  ownerRoute('/dsh-access/hub/connect', async (req, res) => {
    const body = await readJson(req)
    if (typeof body.host !== 'string' || !Number.isInteger(body.port)) {
      sendJson(res, 400, { ok: false, error: '缺少 host 或 port' })
      return
    }
    const value = await hubLink.connect({
      host: body.host,
      port: body.port,
      token: typeof body.token === 'string' ? body.token : '',
      name: typeof body.name === 'string' ? body.name : undefined,
    })
    sendJson(res, 200, { ok: true, value })
  })

  ownerRoute('/dsh-access/hub/disconnect', (req, res) => {
    sendJson(res, 200, { ok: true, value: hubLink.disconnect() })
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
    for (const dispose of disposers.splice(0)) {
      try { dispose() } catch (error) { log.warn?.('[dsh-access] 路由释放失败:', error) }
    }
    hubLink.disconnect()
    void access.dispose()
  })

  log.info?.('[dsh-access] connector 已加载（默认关闭，监听未启动）')
}
