/**
 * 本机 owner 会话（cookie）缓存。
 *
 * DSH 的 owner cookie 是用 launch token 换来的；DSH 0.3 会把每一次交换都记成
 * 一条新的浏览器登录（device binding），并且本次交换会改写整份凭据 journal。
 * 如果每条经 hub 转发的请求都重新交换一次，一次页面加载就会产生上百条登录、
 * 把 journal 写成几 MB，交换本身也会因为串行写盘而越来越慢，最终表现为
 * 远端页面一直转圈 / 资源加载超时。
 *
 * 这里按 origin 复用一张 cookie，直到：
 *   - cookie 的 Max-Age 快到期（提前一点重新交换）；
 *   - 宿主返回 401（cookie 被撤销、密钥轮换等），由调用方 invalidate；
 *   - origin 改变（另一个监听端口）。
 * 并发请求共享同一次交换，避免启动时同时发起多次交换。
 */

/** DSH 0.3 默认 cookieMaxAgeDays=30；没有 Max-Age 时用保守的兜底值。 */
const FALLBACK_MAX_AGE_SECONDS = 12 * 60 * 60
/** 到期前提前刷新的最大提前量（避免刚好卡在边界）。 */
const MAX_REFRESH_EARLY_MS = 60_000

/**
 * 解析 token 交换响应里的 Set-Cookie。
 * @param {string} header Set-Cookie 头原文（只取第一张 cookie，与 DSH 行为一致）。
 * @returns {{ cookie: string, maxAgeSeconds: number } | undefined}
 */
export function parseOwnerCookie(header) {
  if (typeof header !== 'string' || header.length === 0) return undefined
  const cookie = header.split(';')[0]
  if (!cookie.includes('=')) return undefined
  const match = /(?:^|;)\s*max-age=(\d+)/i.exec(header)
  const maxAgeSeconds = match ? Number(match[1]) : FALLBACK_MAX_AGE_SECONDS
  return { cookie, maxAgeSeconds: Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0 ? maxAgeSeconds : FALLBACK_MAX_AGE_SECONDS }
}

/**
 * 按 origin 缓存 owner cookie。
 *
 * @param {(origin: string) => Promise<{ cookie: string, maxAgeSeconds?: number } | string>} mint
 *   交换一张新 cookie；返回字符串时按兜底有效期缓存。
 * @param {{ now?: () => number }} [options]
 */
export class OwnerCookieCache {
  #mint
  #now
  /** @type {Map<string, { cookie: string, expiresAt: number }>} */
  #cookies = new Map()
  /** @type {Map<string, Promise<string>>} */
  #pending = new Map()

  constructor(mint, options = {}) {
    this.#mint = mint
    this.#now = options.now ?? Date.now
  }

  /**
   * 取一张可用的 owner cookie；缓存未命中或即将过期时只交换一次。
   * @param {string} origin 本机主监听 origin
   * @returns {Promise<string>}
   */
  async get(origin) {
    const cached = this.#cookies.get(origin)
    if (cached && cached.expiresAt > this.#now()) return cached.cookie
    if (cached) this.#cookies.delete(origin)

    let pending = this.#pending.get(origin)
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(() => this.#mint(origin))
        .then(result => {
          const cookie = typeof result === 'string' ? result : result.cookie
          const maxAgeSeconds = typeof result === 'string' ? FALLBACK_MAX_AGE_SECONDS : result.maxAgeSeconds
          const lifetimeMs = (Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0 ? maxAgeSeconds : FALLBACK_MAX_AGE_SECONDS) * 1000
          const earlyMs = Math.min(MAX_REFRESH_EARLY_MS, Math.floor(lifetimeMs * 0.1))
          this.#cookies.set(origin, { cookie, expiresAt: this.#now() + Math.max(0, lifetimeMs - earlyMs) })
          return cookie
        })
        .finally(() => {
          if (this.#pending.get(origin) === pending) this.#pending.delete(origin)
        })
      this.#pending.set(origin, pending)
    }
    return pending
  }

  /**
   * 丢弃缓存（宿主 401 后调用）；不影响已经发出的交换，下一次 get 会重新交换。
   * @param {string} [origin] 不传时清空全部 origin
   */
  invalidate(origin) {
    if (origin === undefined) this.#cookies.clear()
    else this.#cookies.delete(origin)
  }
}
