/**
 * 隧道协议的公共小工具：hostId 格式与常量时间比较。
 * tunnel.js（TCP 路径）与 agent-ws.js（/agent 路径）共用，避免两份规则漂移。
 */
import { timingSafeEqual } from 'node:crypto'

/** hostId 允许的格式：首字符字母数字，其余字母数字与 `._-`，最长 128。 */
export const HOST_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 常量时间字符串比较；长度不同直接返回 false（长度本身不是秘密）。 */
export function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8')
  const b = Buffer.from(String(right), 'utf8')
  return a.byteLength === b.byteLength && timingSafeEqual(a, b)
}
