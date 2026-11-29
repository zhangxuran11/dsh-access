/**
 * 统一「agent 连接」接口，供 TunnelServer 复用同一套流逻辑。
 *
 * ```js
 * interface AgentLink {
 *   write(buffer): boolean        // 写一个 mux 帧（WS 路径 = 一条二进制消息）
 *   onData(cb): () => void        // cb(chunk: Buffer)
 *   onClose(cb): () => void       // 连接关闭（只触发一次）
 *   onError(cb): () => void       // 底层错误
 *   pause(): void                 // 背压：暂停读取
 *   resume(): void
 *   end(buffer?): void            // 写完可选帧后关闭
 *   destroy(): void
 *   readonly destroyed: boolean
 *   readonly writable: boolean
 *   setNoDelay?(value): void
 *   setKeepAlive?(enable, ms): void
 * }
 * ```
 *
 * TCP 路径用 {@link createTcpLink} 适配；/agent 的 WebSocket 路径直接用
 * ws.js 里的 `WsConnection`（它实现了同一接口），因此 tunnel.js 里没有任何
 * 「这是 TCP 还是 WS」的判断。
 */

/**
 * 把 node:net socket 包成 AgentLink。
 * @param {import('node:net').Socket} socket
 */
export function createTcpLink(socket) {
  const dataListeners = new Set()
  const closeListeners = new Set()
  const errorListeners = new Set()
  let closed = false

  socket.setNoDelay?.(true)
  socket.setKeepAlive?.(true, 30_000)

  socket.on('data', chunk => {
    for (const listener of dataListeners) listener(chunk)
  })
  socket.on('error', error => {
    for (const listener of errorListeners) listener(error)
  })
  socket.on('close', () => {
    closed = true
    for (const listener of closeListeners) listener()
  })

  return {
    get destroyed() {
      return socket.destroyed
    },
    get writable() {
      return !closed && !socket.destroyed && socket.writable
    },
    write(buffer) {
      if (closed || socket.destroyed || !socket.writable) return false
      try {
        // 返回「是否写入成功」而不是 socket.write 的背压信号：TunnelServer 把
        // false 当成连接已坏（会 abort 流），背压由底层缓冲 + pause/resume 处理。
        socket.write(buffer)
        return true
      } catch {
        return false
      }
    },
    onData(listener) {
      dataListeners.add(listener)
      return () => dataListeners.delete(listener)
    },
    onClose(listener) {
      if (closed) {
        queueMicrotask(listener)
        return () => {}
      }
      closeListeners.add(listener)
      return () => closeListeners.delete(listener)
    },
    onError(listener) {
      errorListeners.add(listener)
      return () => errorListeners.delete(listener)
    },
    pause() {
      socket.pause()
    },
    resume() {
      socket.resume()
    },
    end(buffer) {
      if (closed || socket.destroyed) return
      try {
        if (buffer?.byteLength) socket.end(buffer)
        else socket.end()
      } catch {
        socket.destroy()
      }
    },
    destroy() {
      socket.destroy()
    },
    setNoDelay(value) {
      socket.setNoDelay?.(value)
    },
    setKeepAlive(enable, ms) {
      socket.setKeepAlive?.(enable, ms)
    },
  }
}
