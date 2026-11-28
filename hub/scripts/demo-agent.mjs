#!/usr/bin/env node
/**
 * 手动验证用的假 agent。
 *
 * 用法：
 *   node hub/scripts/demo-agent.mjs [hostId] [name]
 *
 * 环境变量：
 *   HUB_TUNNEL_HOST  默认 127.0.0.1
 *   HUB_TUNNEL_PORT  默认 8788
 *   HUB_AGENT_TOKEN  默认 dev-agent-token
 *
 * 行为：HELLO → 收 OPEN → 回 200 + "hello from <hostId>"（DATA + END）。
 */
import { connect } from 'node:net'

import { encodeFrame, encodeJsonFrame, FrameDecoder, FRAME, parseJson } from '../lib/mux.js'

const host = process.env.HUB_TUNNEL_HOST || '127.0.0.1'
const port = Number(process.env.HUB_TUNNEL_PORT || 8788)
const token = process.env.HUB_AGENT_TOKEN ?? 'dev-agent-token'
const hostId = process.argv[2] || process.env.HUB_HOST_ID || 'demo-host'
const name = process.argv[3] || `demo-${hostId}`

const socket = connect({ host, port })
const decoder = new FrameDecoder()
let closed = false

function finish(code = 0) {
  if (closed) return
  closed = true
  socket.end()
  process.exitCode = code
}

socket.on('connect', () => {
  console.log(`[demo-agent] 已连接 ${host}:${port}，发送 HELLO hostId=${hostId} name=${name}`)
  socket.write(encodeJsonFrame(FRAME.HELLO, 0, {
    token,
    hostId,
    name,
    version: '0.1.0-demo',
  }))
})

socket.on('data', chunk => {
  let frames
  try {
    frames = decoder.push(chunk)
  } catch (error) {
    console.error(`[demo-agent] 帧解码失败: ${error.message}`)
    socket.destroy()
    return
  }

  for (const frame of frames) {
    if (frame.type === FRAME.HELLO_OK) {
      console.log(`[demo-agent] HELLO_OK：${frame.payload.toString('utf8')}`)
      continue
    }

    if (frame.type === FRAME.OPEN) {
      const request = parseJson(frame.payload) ?? {}
      const body = `hello from ${hostId}`
      console.log(`[demo-agent] OPEN streamId=${frame.streamId} ${request.method ?? 'GET'} ${request.path ?? '/'}`)
      socket.write(encodeJsonFrame(FRAME.OPEN_OK, frame.streamId, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': Buffer.byteLength(body),
          'x-demo-agent': hostId,
        },
      }))
      socket.write(encodeFrame(FRAME.DATA, frame.streamId, Buffer.from(body, 'utf8')))
      socket.write(encodeFrame(FRAME.END, frame.streamId))
      console.log(`[demo-agent] 已响应 200 "${body}"（浏览器访问 http://127.0.0.1:8787/hosts）`)
      continue
    }

    if (frame.type === FRAME.PING) {
      socket.write(encodeFrame(FRAME.PONG, 0, frame.payload))
      continue
    }

    if (frame.type === FRAME.CLOSE) {
      const reason = parseJson(frame.payload)?.reason ?? 'unknown'
      console.log(`[demo-agent] CLOSE streamId=${frame.streamId} reason=${reason}`)
    }
  }
})

socket.on('error', error => {
  console.error(`[demo-agent] 连接错误: ${error.message}`)
  console.error('[demo-agent] 请确认 hub 已启动（默认隧道端口 8788），token 与环境变量一致。')
  finish(1)
})

socket.on('close', () => {
  if (!closed) {
    closed = true
    console.log('[demo-agent] 连接已关闭')
  }
})

process.once('SIGINT', () => {
  console.log('[demo-agent] 收到 SIGINT，断开')
  finish(0)
})
