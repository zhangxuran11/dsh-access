/**
 * Host 侧审批桥：把 dsh 的 `approval/request` waterfall 挂起，等手机 App
 * 通过 HTTP 轮询查询并作答。
 *
 * 设计要点：
 *   - 监听器是这套部署的「最终应答者」：每个请求都由手机作答，不调用 `next()`
 *     委托给 Web UI 等其它应答者，避免两处同时显示/争抢同一个决定。
 *   - 失败一律关闭：超时、插件停用、请求被取消都返回 closed outcome，绝不默认放行。
 *   - 所有状态只在内存里；日志只出现 id 与 tool 名，不打印 reason / 命令参数
 *     （它们可能含敏感内容）。
 *
 * 文档：`@deepseek-ai/dsh/docs/subsystems/approval.md`
 * 事件签名：`'approval/request'(req: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>)`
 */
import { randomUUID } from 'node:crypto'

/** 默认审批等待时间：120 秒。 */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000

/** 手机「在线」判定窗口：最近一次轮询在这个窗口内，才认为手机在看着。 */
export const DEFAULT_PRESENCE_WINDOW_MS = 5_000

/** 没有手机在轮询时，等多久把请求委托回 Web UI。 */
export const DEFAULT_DELEGATE_DELAY_MS = 1_500

/** 已决请求保留多久，用于把重复 decide 区分成 409 而不是 404。 */
export const DECIDED_RETENTION_MS = 10 * 60_000

/** reason / displayReason 存进列表时截断，避免一条消息撑爆响应。 */
const MAX_REASON_CHARS = 500
const MAX_PARAMS_CHARS = 200

function asText(value) {
  return typeof value === 'string' ? value : ''
}

function truncate(value, limit) {
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

/**
 * 从 ApprovalRequestEvent 里能拿到的「参数摘要」。
 *
 * dsh 的审批请求刻意不带工具参数（答案方通过 `callId` 关联已经流到前端的
 * tool/call），所以这里只登记 callId 与可选的本地化说明，不复制命令内容。
 */
function summarizeParams(request) {
  const params = {}
  if (request?.callId !== undefined && request.callId !== null) {
    params.callId = String(request.callId)
  }
  const display = request?.displayReason
  if (display && typeof display === 'object' && typeof display.en === 'string' && display.en !== '') {
    params.displayReason = truncate(display.en, MAX_PARAMS_CHARS)
  }
  return params
}

/**
 * 创建审批桥。
 *
 * @param {object} [options]
 * @param {object} [options.log] 日志对象（info/warn/error）
 * @param {number} [options.timeoutMs] 等待决定的上限；默认 120s
 * @param {() => number} [options.now] 可注入时钟（测试用）
 * @returns {{
 *   handle: (request: object, next?: Function) => Promise<string>,
 *   list: () => object[],
 *   decide: (id: string, decision: string) => object,
 *   httpList: () => {status: number, body: object},
 *   httpDecide: (body: object) => {status: number, body: object},
 *   pendingCount: () => number,
 *   dispose: () => void,
 * }}
 */
export function createApprovalBridge({
  log = console,
  timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
  presenceWindowMs = DEFAULT_PRESENCE_WINDOW_MS,
  delegateDelayMs = DEFAULT_DELEGATE_DELAY_MS,
  now = Date.now,
} = {}) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`审批超时必须是正数，当前值: ${timeoutMs}`)
  }
  const effectiveTimeoutMs = Math.floor(timeoutMs)

  /** id -> entry；已决 entry 会保留一小段时间用于 409 去重。 */
  const entries = new Map()
  /** 最近一次手机轮询的时间；0 表示从没轮询过。 */
  let lastPollAt = 0
  let disposed = false

  /** 手机每轮询一次就调用，用于判断"有没有人在看着"。 */
  function notePoll() {
    lastPollAt = now()
  }

  /** 当前是否有手机在轮询（窗口内）。 */
  function phonePresent() {
    return lastPollAt > 0 && now() - lastPollAt <= presenceWindowMs
  }

  /** 清掉已经过保留期的 tombstone。 */
  function prune() {
    const cutoff = now() - DECIDED_RETENTION_MS
    for (const [id, entry] of entries) {
      if (entry.settled && entry.settledAt !== null && entry.settledAt < cutoff) entries.delete(id)
    }
  }

  /**
   * 只结算一次；之后的重复决定返回 false，由调用方映射成 409。
   * 结算时立即清定时器与 abort 监听，避免泄漏。
   */
  function settle(entry, outcome) {
    if (entry.settled) return false
    entry.settled = true
    entry.outcome = outcome
    entry.settledAt = now()
    if (entry.timer !== null) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    if (entry.delegateTimer !== null) {
      clearTimeout(entry.delegateTimer)
      entry.delegateTimer = null
    }
    if (entry.signal !== null && entry.abortListener !== null) {
      entry.signal.removeEventListener('abort', entry.abortListener)
    }
    entry.signal = null
    entry.abortListener = null
    const resolve = entry.resolve
    entry.resolve = null
    resolve?.(outcome)
    return true
  }

  function armTimeout(entry) {
    entry.timer = setTimeout(() => {
      entry.timer = null
      if (entry.settled) return
      // 只记录 id 与 tool，不记录 reason/参数。
      log.warn?.(`[dsh-access] 审批超时 ${entry.id} (tool=${entry.tool})，按 unavailable 关闭`)
      settle(entry, 'unavailable')
    }, effectiveTimeoutMs)
  }

  /**
   * 没有手机在轮询时，把请求交还给后续应答者（Web UI）。
   *
   * 为什么需要：本桥用 `prepend` 抢在 Web UI 前面，如果手机没开，
   * 桌面端就永远收不到审批、只能等 120 秒超时失败。
   * 因此「手机在窗口内轮询过」才由本桥独占，否则延迟一小段就调 `next()`。
   */
  function armDelegation(entry) {
    if (!entry.next) return
    if (phonePresent()) return
    entry.delegateTimer = setTimeout(() => {
      entry.delegateTimer = null
      if (entry.settled) return
      if (phonePresent()) {
        // 手机刚好在这段时间里开始轮询：继续等它决定。
        log.info?.(`[dsh-access] 手机开始轮询，继续等待审批 ${entry.id}`)
        return
      }
      entry.delegated = true
      log.info?.(`[dsh-access] 审批无手机应答，委托 Web UI ${entry.id} (tool=${entry.tool})`)
      Promise.resolve()
        .then(() => entry.next())
        .then(outcome => {
          if (entry.settled) return
          const normalized = ['allowed-once', 'rejected', 'cancelled', 'unavailable'].includes(outcome)
            ? outcome
            : 'unavailable'
          settle(entry, normalized)
        })
        .catch(() => {
          if (!entry.settled) settle(entry, 'unavailable')
        })
    }, delegateDelayMs)
    entry.delegateTimer.unref?.()
  }

  /**
   * waterfall 监听器本体：手机在轮询时由本桥独占作答，否则委托 Web UI。
   */
  function handle(request, next) {
    if (disposed) return Promise.resolve('unavailable')
    if (request?.signal?.aborted) return Promise.resolve('cancelled')

    prune()

    const createdAt = now()
    const entry = {
      id: randomUUID(),
      sessionId: asText(request?.agent?.session?.id),
      tool: asText(request?.toolName) || 'unknown',
      reason: truncate(asText(request?.reason), MAX_REASON_CHARS),
      params: summarizeParams(request),
      createdAt,
      expiresAt: createdAt + effectiveTimeoutMs,
      settled: false,
      outcome: null,
      settledAt: null,
      resolve: null,
      timer: null,
      delegateTimer: null,
      delegated: false,
      next: typeof next === 'function' ? next : null,
      signal: null,
      abortListener: null,
    }
    entries.set(entry.id, entry)

    // 只打印 tool 与 id。
    log.info?.(`[dsh-access] 审批请求 ${entry.id} (tool=${entry.tool})`)

    return new Promise(resolve => {
      entry.resolve = resolve

      const signal = request?.signal
      if (signal && typeof signal.addEventListener === 'function') {
        entry.signal = signal
        entry.abortListener = () => {
          if (entry.settled) return
          log.info?.(`[dsh-access] 审批取消 ${entry.id} (tool=${entry.tool})`)
          settle(entry, 'cancelled')
        }
        signal.addEventListener('abort', entry.abortListener, { once: true })
        // 监听器注册与检查之间可能刚好 abort。
        if (signal.aborted) {
          entry.abortListener()
          return
        }
      }

      armTimeout(entry)
      armDelegation(entry)
    })
  }

  /** 当前待决请求（按到达顺序），手机轮询用。 */
  function list() {
    prune()
    return [...entries.values()]
      .filter(entry => !entry.settled)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map(entry => ({
        id: entry.id,
        sessionId: entry.sessionId,
        tool: entry.tool,
        reason: entry.reason,
        params: { ...entry.params },
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt,
      }))
  }

  /**
   * 记录一次决定。
   * @returns {{status:'ok', outcome:string}|{status:'not-found'}|{status:'conflict', outcome:string}|{status:'invalid'}}
   */
  function decide(id, decision) {
    const outcome = decision === 'allow'
      ? 'allowed-once'
      : decision === 'deny' ? 'rejected' : null
    if (outcome === null) return { status: 'invalid' }

    prune()
    const entry = entries.get(id)
    if (!entry) return { status: 'not-found' }
    if (entry.settled) return { status: 'conflict', outcome: entry.outcome }
    if (entry.delegated) return { status: 'conflict', outcome: 'delegated' }

    settle(entry, outcome)
    // 只打印 id / tool / outcome。
    log.info?.(`[dsh-access] 审批决定 ${entry.id} -> ${outcome} (tool=${entry.tool})`)
    return { status: 'ok', outcome }
  }

  /** GET /dsh-access/approvals 的响应。 */
  function httpList() {
    return { status: 200, body: { ok: true, value: { approvals: list() } } }
  }

  /** POST /dsh-access/approvals/decide 的响应：未知 404、已决 409、参数错 400。 */
  function httpDecide(body) {
    if (typeof body?.id !== 'string' || body.id.trim() === '') {
      return { status: 400, body: { ok: false, error: '缺少审批 id' } }
    }
    if (body.decision !== 'allow' && body.decision !== 'deny') {
      return { status: 400, body: { ok: false, error: "decision 必须是 'allow' 或 'deny'" } }
    }

    const result = decide(body.id.trim(), body.decision)
    if (result.status === 'not-found') {
      return { status: 404, body: { ok: false, error: '未知审批请求' } }
    }
    if (result.status === 'conflict') {
      return {
        status: 409,
        body: { ok: false, error: '该审批请求已处理', outcome: result.outcome },
      }
    }
    return { status: 200, body: { ok: true } }
  }

  /** 待决数量（测试/诊断）。 */
  function pendingCount() {
    let count = 0
    for (const entry of entries.values()) if (!entry.settled) count += 1
    return count
  }

  /**
   * 插件停用：所有待决请求按 unavailable 关闭（fail closed），不再接受新请求。
   * 重复调用安全。
   */
  function dispose() {
    if (disposed) return
    disposed = true
    let pending = 0
    for (const entry of entries.values()) {
      if (!entry.settled) pending += 1
      settle(entry, 'unavailable')
    }
    entries.clear()
    if (pending > 0) {
      log.info?.(`[dsh-access] 审批桥已停用，${pending} 个待决请求按 unavailable 关闭`)
    }
  }

  return { handle, list, decide, httpList, httpDecide, pendingCount, dispose, notePoll }
}
