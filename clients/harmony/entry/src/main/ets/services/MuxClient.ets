import { webSocket } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { EVENTS_MAX_MESSAGES } from './SessionApi';

/**
 * dsh 的 WebSocket 多路复用客户端（/api/remote.mux）。
 *
 * 协议事实（逆向后确认，详见 .tmp/mux-protocol.md）：
 *   - 子协议：不使用 Sec-WebSocket-Protocol；帧是 RFC6455 文本帧。
 *   - 客户端没有“首帧/订阅帧”之外的握手动作；每个逻辑流发一帧 open：
 *       {"type":"open","streamId":"<任意非空字符串>","endpoint":"session/follow","payload":{"args":{...}}}
 *   - 服务端下行为 {"type":"item"|"error"|"end","streamId":...}；没有 rpcId。
 *   - 取消：{"type":"cancel","streamId":...}。
 *   - 服务端每 2s 发 Ping 控制帧（2 字节 0x89 0x00），由底层自动回 Pong，不是业务帧。
 *
 * 这一层只负责“连接 + 订阅 + 解析”，不碰 UI；页面通过 MuxEvent 增量更新。
 */

const LOG_DOMAIN: number = 0x0A13;
const LOG_TAG: string = 'MuxClient';
/** 连接/订阅超过这个时间没有 open 就回退轮询。 */
const CONNECT_TIMEOUT_MS: number = 8000;

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

// ---------------------------------------------------------------- 客户端 -> 服务端

class FollowAddress {
  kind: string = 'session';
  sessionId: string = '';
}

class FollowRequest {
  address: FollowAddress = new FollowAddress();
  /** 订阅 process-local assistant 增量帧（text-delta 等）。 */
  assistantStream: boolean = true;
  maxMessages: number = EVENTS_MAX_MESSAGES;
}

class FollowArgs {
  request: FollowRequest = new FollowRequest();
}

class OpenPayload {
  args: FollowArgs = new FollowArgs();
}

class OpenFrame {
  type: string = 'open';
  streamId: string = '';
  endpoint: string = 'session/follow';
  payload: OpenPayload = new OpenPayload();
}

class CancelFrame {
  type: string = 'cancel';
  streamId: string = '';
}

// ---------------------------------------------------------------- 服务端 -> 客户端

/** assistant-stream.frame.chunk 里我们关心的字段（LLM StreamChunk）。 */
class StreamChunk {
  type: string = '';
  text: string = '';
  index: number = 0;
}

class StreamOutcome {
  kind: string = '';
}

class StreamFrame {
  type: string = '';
  attemptId: string = '';
  revision: number = 0;
  index: number = 0;
  turn: number = 0;
  step: number = 0;
  chunk: Object | null = null;
  outcome: StreamOutcome | null = null;
}

class ItemValue {
  type: string = '';
  /** snapshot 用。 */
  records: Object[] | null = null;
  cursor: number = 0;
  hasMore: boolean = false;
  /** event 帧用：SessionWireEvent。 */
  event: Object | null = null;
  /** assistant-stream 帧用。 */
  frame: StreamFrame | null = null;
}

class ServerError {
  code: string = '';
  message: string = '';
}

class ServerFrame {
  type: string = '';
  streamId: string = '';
  value: ItemValue | null = null;
  error: ServerError | null = null;
}

// ---------------------------------------------------------------- 页面事件

/** MuxClient 解析后交给页面的统一事件。 */
export class MuxEvent {
  /** open | snapshot | event | assistant-start | assistant-chunk | assistant-end | down */
  kind: string = '';
  reason: string = '';
  /** snapshot */
  records: Object[] | null = null;
  cursor: number = 0;
  hasMore: boolean = false;
  /** event */
  event: Object | null = null;
  /** assistant-stream */
  attemptId: string = '';
  index: number = 0;
  text: string = '';
  turn: number = 0;
  step: number = 0;
  outcome: string = '';

  static of(kind: string): MuxEvent {
    const event: MuxEvent = new MuxEvent();
    event.kind = kind;
    return event;
  }
}

/** hub 的 http(s) base 转成 ws(s) base。 */
function toWebSocketBase(httpBase: string): string {
  if (httpBase.startsWith('https://')) {
    return 'wss://' + httpBase.substring('https://'.length);
  }
  if (httpBase.startsWith('http://')) {
    return 'ws://' + httpBase.substring('http://'.length);
  }
  return httpBase;
}

export class MuxClient {
  private readonly hostId: string;
  private readonly sessionId: string;
  private readonly emit: (event: MuxEvent) => void;
  private socket: webSocket.WebSocket | null = null;
  private streamId: string = '';
  private opened: boolean = false;
  private stopped: boolean = false;
  private downNotified: boolean = false;
  private connectTimer: number = -1;
  private static counter: number = 0;

  constructor(hostId: string, sessionId: string, emit: (event: MuxEvent) => void) {
    this.hostId = hostId;
    this.sessionId = sessionId;
    this.emit = emit;
  }

  isLive(): boolean {
    return this.opened && !this.stopped;
  }

  /** 只分配非空、连接内唯一的 streamId；服务端不要求 UUID。 */
  private static nextStreamId(): string {
    MuxClient.counter++;
    return 'mux-' + Date.now().toString() + '-' + MuxClient.counter.toString();
  }

  private muxUrl(): string {
    const base: string = toWebSocketBase(AppConfig.getHubBaseUrl());
    return base + '/h/' + encodeURIComponent(this.hostId) + '/api/remote.mux';
  }

  start(): void {
    if (this.stopped || this.socket !== null) {
      return;
    }
    const cookie: string = Session.getCookie();
    if (cookie.length === 0) {
      this.notifyDown('尚未登录');
      return;
    }

    this.streamId = MuxClient.nextStreamId();
    const url: string = this.muxUrl();
    logInfo('connecting ' + url);
    const socket: webSocket.WebSocket = webSocket.createWebSocket();
    this.socket = socket;

    socket.on('open', (err: BusinessError, value: Object) => {
      if (this.stopped || this.socket !== socket) {
        return;
      }
      this.opened = true;
      this.clearConnectTimer();
      logInfo('open, streamId=' + this.streamId);
      this.sendOpen(socket);
    });

    socket.on('message', (err: BusinessError, data: string | ArrayBuffer) => {
      if (this.stopped || this.socket !== socket) {
        return;
      }
      // 服务端只发文本帧；binary 说明协议不一致，忽略并等 close/超时。
      if (typeof data === 'string') {
        this.handleText(data);
      }
    });

    socket.on('close', (err: BusinessError, value: webSocket.CloseResult) => {
      const code: number = value !== null && value !== undefined ? value.code : 0;
      this.notifyDown('连接关闭（' + code.toString() + '）');
    });

    socket.on('error', (err: BusinessError) => {
      const message: string = err !== null && err !== undefined && err.message ? err.message : '未知错误';
      this.notifyDown('WebSocket 错误：' + message);
    });

    this.connectTimer = setTimeout(() => {
      if (!this.opened) {
        this.notifyDown('连接超时');
      }
    }, CONNECT_TIMEOUT_MS);

    socket.connect(url, { header: { 'Cookie': cookie } })
      .then((ok: boolean) => {
        if (!ok) {
          this.notifyDown('握手失败');
        }
      })
      .catch((error: BusinessError) => {
        const message: string = error !== null && error !== undefined && error.message
          ? error.message : '连接失败';
        this.notifyDown('连接失败：' + message);
      });
  }

  /** 页面隐藏/退出：主动关闭，不触发 down（避免页面已隐藏还去开轮询）。 */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.opened = false;
    this.clearConnectTimer();
    const socket: webSocket.WebSocket | null = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.close({ code: 1000, reason: 'page hidden' })
        .then((ok: boolean) => {
          logInfo('closed: ' + ok.toString());
        })
        .catch((error: BusinessError) => {
          logInfo('close failed: ' + error.message);
        });
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== -1) {
      clearTimeout(this.connectTimer);
      this.connectTimer = -1;
    }
  }

  private sendOpen(socket: webSocket.WebSocket): void {
    const frame: OpenFrame = new OpenFrame();
    frame.streamId = this.streamId;
    frame.payload.args.request.address.sessionId = this.sessionId;
    frame.payload.args.request.assistantStream = true;
    frame.payload.args.request.maxMessages = EVENTS_MAX_MESSAGES;
    const text: string = JSON.stringify(frame);
    logInfo('send open: ' + text);
    socket.send(text)
      .then((ok: boolean) => {
        if (!ok) {
          this.notifyDown('订阅发送失败');
        }
      })
      .catch((error: BusinessError) => {
        this.notifyDown('订阅发送失败：' + error.message);
      });
  }

  private handleText(text: string): void {
    let frame: ServerFrame;
    try {
      frame = JSON.parse(text) as ServerFrame;
    } catch (error) {
      logError('无法解析服务端帧：' + text.substring(0, 160));
      return;
    }
    if (frame.type === 'end') {
      this.notifyDown('服务端结束流');
      return;
    }
    if (frame.type === 'error') {
      const message: string = frame.error !== null && frame.error !== undefined
        ? frame.error.code + '：' + frame.error.message : '服务端返回错误';
      this.notifyDown(message);
      return;
    }
    if (frame.type !== 'item' || frame.value === null || frame.value === undefined) {
      return;
    }
    const value: ItemValue = frame.value;
    if (value.type === 'snapshot') {
      const event: MuxEvent = MuxEvent.of('snapshot');
      event.records = value.records;
      event.cursor = value.cursor !== undefined ? value.cursor : 0;
      event.hasMore = value.hasMore === true;
      this.emit(event);
      return;
    }
    if (value.type === 'event') {
      if (value.event === null || value.event === undefined) {
        return;
      }
      const event: MuxEvent = MuxEvent.of('event');
      event.event = value.event;
      this.emit(event);
      return;
    }
    if (value.type === 'assistant-stream') {
      this.handleAssistantFrame(value.frame);
    }
  }

  private handleAssistantFrame(frame: StreamFrame | null): void {
    if (frame === null || frame === undefined) {
      return;
    }
    if (frame.type === 'start') {
      const event: MuxEvent = MuxEvent.of('assistant-start');
      event.attemptId = frame.attemptId;
      event.turn = frame.turn;
      event.step = frame.step;
      this.emit(event);
      return;
    }
    if (frame.type === 'chunk') {
      if (frame.chunk === null || frame.chunk === undefined) {
        return;
      }
      const chunk: StreamChunk = frame.chunk as StreamChunk;
      // 只把正文增量送进消息列表；reasoning-delta / tool-call-delta 忽略。
      if (chunk.type === 'text-delta' && chunk.text !== undefined && chunk.text.length > 0) {
        const event: MuxEvent = MuxEvent.of('assistant-chunk');
        event.attemptId = frame.attemptId;
        event.index = frame.index;
        event.text = chunk.text;
        this.emit(event);
      }
      return;
    }
    if (frame.type === 'end') {
      const event: MuxEvent = MuxEvent.of('assistant-end');
      event.attemptId = frame.attemptId;
      event.outcome = frame.outcome !== null && frame.outcome !== undefined ? frame.outcome.kind : '';
      this.emit(event);
    }
  }

  /** 只通知一次；页面据此回退到 2s 轮询。 */
  private notifyDown(reason: string): void {
    if (this.stopped || this.downNotified) {
      return;
    }
    this.downNotified = true;
    this.opened = false;
    this.clearConnectTimer();
    const socket: webSocket.WebSocket | null = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.close({ code: 1000, reason: 'mux down' })
        .then((ok: boolean) => {
          logInfo('down close: ' + ok.toString());
        })
        .catch((error: BusinessError) => {
          logInfo('down close failed: ' + error.message);
        });
    }
    logError('down: ' + reason);
    const event: MuxEvent = MuxEvent.of('down');
    event.reason = reason;
    this.emit(event);
  }
}
