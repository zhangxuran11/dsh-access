/**
 * 获取能换取 owner Cookie 的带 token URL。
 *
 * DSH 0.3+ 把 token 交换收进了 host-authentication-token 插件，只通过
 * `webserver/entry-url` 事件对外提供带 token 的入口 URL；旧版 0.2.x 则是
 * `connection.authenticatedUrl(baseUrl)`。这里两者都兼容。
 */
export function entryTokenUrl(ctx, baseUrl) {
  try {
    const entries = []
    // 传 null 作为 this，避免事件按本插件上下文过滤掉全局的 token provider 监听器。
    ctx.emit(null, 'webserver/entry-url', baseUrl, entries)
    for (const entry of entries) {
      if (!entry || typeof entry.url !== 'string') continue
      try {
        const url = new URL(entry.url)
        if (url.searchParams.has('token')) return entry.url
      } catch {
        // 忽略无效 URL
      }
    }
  } catch {
    // 没有该事件时回落旧 API
  }
  const connection = ctx.connection ?? ctx.get?.('connection')
  if (connection?.authenticatedUrl) {
    try {
      return connection.authenticatedUrl(baseUrl)
    } catch {
      // 旧 API 不可用
    }
  }
  return ''
}
