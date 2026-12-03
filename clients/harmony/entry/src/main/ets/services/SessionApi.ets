import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { ChatMessage, SessionGroup, SessionRow } from '../common/SessionModels';
import { HubApiError } from './HubApi';

/**
 * 主机侧 dsh API（经 hub 的 /h/<hostId>/api/... 反向代理转发）。
 *
 * 全部是普通 HTTP POST，不碰 WebSocket：
 *   session/list    args {"_request":{}}
 *   session/events  args {"request":{"address":{"kind":"session","sessionId":...},"maxMessages":N}}
 *   session/prompt  args {"request":{"requestId":...,"sessionId":...,"mode":"queue","content":[{"type":"text","text":...}]}}
 *
 * 请求形状来自 dsh-api-session-controller 的 src/types.ts（SessionListRequest /
 * SessionPageRequest / SessionPromptRequest）与 s3 实测证据，响应统一是
 * {"type":"server-response","rpcId":...,"result":{"ok":true,"value":...}}。
 */

const CONNECT_TIMEOUT_MS: number = 5000;
/** 历史页可能一次带几十条事件（含 request/header），读超时给足。 */
const READ_TIMEOUT_MS: number = 15000;
const LOG_DOMAIN: number = 0x0A12;
const LOG_TAG: string = 'SessionApi';
/** 一次拉多少条"消息"（服务端按消息数计页，附带的事件不占预算）。 */
export const EVENTS_MAX_MESSAGES: number = 30;
/** 页面最多渲染多少条，防止长会话无限增长。 */
const MAX_RENDER_MESSAGES: number = 300;

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? text.substring(0, limit) + '…' : text;
}

/** 折叠成一行摘要（工具参数/结果用）。 */
function collapse(text: string, limit: number): string {
  const oneLine: string = text.replace(/\s+/g, ' ').trim();
  return truncate(oneLine, limit);
}

// ---------------------------------------------------------------- 请求信封

class EmptyArgs {
}

class ListArgs {
  _request: EmptyArgs = new EmptyArgs();
}

class SessionAddress {
  kind: string = 'session';
  sessionId: string = '';
}

class PageRequest {
  address: SessionAddress = new SessionAddress();
  maxMessages: number = EVENTS_MAX_MESSAGES;
}

class PageArgs {
  request: PageRequest = new PageRequest();
}

class PromptTextPart {
  type: string = 'text';
  text: string = '';
}

class PromptRequest {
  requestId: string = '';
  sessionId: string = '';
  mode: string = 'queue';
  content: PromptTextPart[] = [];
}

class PromptArgs {
  request: PromptRequest = new PromptRequest();
}

class RpcPayload {
  args: Object = new EmptyArgs();
}

class RpcRequestEnvelope {
  type: string = 'client-request';
  rpcId: string = '';
  method: string = '';
  payload: RpcPayload = new RpcPayload();
}

let rpcCounter: number = 0;

function nextRpcId(method: string): string {
  rpcCounter++;
  return 'harmony-' + method.replace('/', '-') + '-' + Date.now().toString() + '-' + rpcCounter.toString();
}

// ---------------------------------------------------------------- 响应信封

class RpcErrorInfo {
  code: string = '';
  message: string = '';
}

class RpcResult {
  ok: boolean = false;
  value: Object | null = null;
  error: RpcErrorInfo | null = null;
}

class RpcResponseEnvelope {
  type: string = '';
  rpcId: string = '';
  result: RpcResult | null = null;
}

class WireContentPart {
  type: string = '';
  text: string = '';
}

class WireMessage {
  role: string = '';
  content: WireContentPart[] | null = null;
}

/** user/message 的 data.source：kind=user 才是人发的，time-context / system-reminder 是注入的上下文。 */
class WireSource {
  kind: string = '';
}

class WireEventData {
  /** assistant/message 与 tool/result 用。 */
  message: WireMessage | null = null;
  /** user/message 用。 */
  content: WireContentPart[] | null = null;
  /** user/message 的来源。 */
  source: WireSource | null = null;
  /** tool/call 用。 */
  name: string = '';
  arguments: string = '';
  isError: boolean = false;
}

class WireEvent {
  type: string = '';
  seq: number = 0;
  time: number = 0;
  data: WireEventData | null = null;
}

class WireRecord {
  type: string = '';
  event: WireEvent | null = null;
}

class EventsValue {
  cursor: number = 0;
  hasMore: boolean = false;
  records: WireRecord[] | null = null;
}

class ProjectionValues {
  title: string = '';
}

class Projections {
  kind: string = '';
  values: ProjectionValues | null = null;
}

class SessionListItem {
  sessionId: string = '';
  updatedAt: number = 0;
  running: boolean = false;
  blank: boolean = false;
  agentAvailable: boolean = false;
  projections: Projections | null = null;
  origin: string = '';
}

class WorkspaceListItem {
  workspaceId: string = '';
  title: string = '';
  path: string = '';
  sessionIds: string[] | null = null;
}

class WorkspaceListValue {
  items: WorkspaceListItem[] | null = null;
  archivedSessionIds: string[] | null = null;
}

class SessionListValue {
  items: SessionListItem[] | null = null;
}

class PromptValue {
  accepted: boolean = false;
}

/** session/events 解析结果。 */
export class SessionEventsPage {
  messages: ChatMessage[] = [];
  cursor: number = 0;
  hasMore: boolean = false;
}

// ---------------------------------------------------------------- 工具函数

/** 取路径最后一段（工作区标题兜底）。 */
function baseName(p: string): string {
  const parts: string[] = p.split(/[\\/]/);
  return parts.length > 0 && parts[parts.length - 1].length > 0 ? parts[parts.length - 1] : p;
}

/** 把 message.content 里的 text 片段拼起来（reasoning 等其它片段忽略）。 */
function partsText(parts: WireContentPart[] | null): string {
  if (parts === null || parts === undefined) {
    return '';
  }
  const texts: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part: WireContentPart = parts[i];
    if (part.type === 'text' && part.text !== undefined && part.text.length > 0) {
      texts.push(part.text);
    }
  }
  return texts.join('\n');
}

function toApiError(error: Object, fallback: string): HubApiError {
  if (error instanceof HubApiError) {
    return error;
  }
  const businessError: BusinessError = error as BusinessError;
  const message: string = businessError.message ? businessError.message : fallback;
  const code: number = businessError.code ? businessError.code : -1;
  return new HubApiError(code, fallback + '：' + message);
}

/** 发一个 RPC，返回 result.value（Object，调用处再 as 成具体形状）。 */
async function postRpc(hostId: string, endpoint: string, args: Object): Promise<Object> {
  const cookie: string = Session.getCookie();
  if (cookie.length === 0) {
    throw new HubApiError(401, '尚未登录');
  }

  const url: string = AppConfig.getHubBaseUrl() + '/h/' + encodeURIComponent(hostId) + '/api/' + endpoint;
  const envelope: RpcRequestEnvelope = new RpcRequestEnvelope();
  envelope.rpcId = nextRpcId(endpoint);
  envelope.method = endpoint;
  envelope.payload.args = args;
  const body: string = JSON.stringify(envelope);

  const request = http.createHttp();
  try {
    logInfo('POST ' + url + ' (' + endpoint + ')');
    const response: http.HttpResponse = await request.request(url, {
      method: http.RequestMethod.POST,
      header: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Cookie': cookie
      },
      extraData: body,
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: CONNECT_TIMEOUT_MS,
      readTimeout: READ_TIMEOUT_MS
    });
    logInfo('POST ' + endpoint + ' -> HTTP ' + response.responseCode);

    if (response.responseCode === 401) {
      Session.clear();
      throw new HubApiError(401, '登录已过期，请重新登录');
    }
    if (response.responseCode === 404) {
      throw new HubApiError(404, 'hub 上找不到该主机或接口（HTTP 404），请确认主机仍在线');
    }
    if (response.responseCode !== 200) {
      throw new HubApiError(response.responseCode,
        endpoint + ' 失败（HTTP ' + response.responseCode.toString() + '）');
    }

    const text: string = response.result as string;
    const parsed: RpcResponseEnvelope = JSON.parse(text) as RpcResponseEnvelope;
    const result: RpcResult | null = parsed ? parsed.result : null;
    if (result === null || result === undefined) {
      throw new HubApiError(response.responseCode, endpoint + ' 响应缺少 result：' + truncate(text, 180));
    }
    if (!result.ok) {
      const failure: RpcErrorInfo | null = result.error;
      const code: string = failure !== null && failure !== undefined && failure.code ? failure.code : 'unknown';
      const message: string = failure !== null && failure !== undefined && failure.message
        ? failure.message : '调用失败';
      throw new HubApiError(response.responseCode, code + '：' + message);
    }
    if (result.value === null || result.value === undefined) {
      return new Object();
    }
    return result.value;
  } catch (error) {
    const apiError: HubApiError = toApiError(error as Object, endpoint + ' 失败');
    logError(endpoint + ' failed: code=' + apiError.code.toString() + ', message=' + apiError.message);
    throw apiError;
  } finally {
    request.destroy();
  }
}

/** 把一条事件翻译成 UI 消息；不关心的事件类型返回 null。 */
function recordToMessage(record: WireRecord): ChatMessage | null {
  if (record.type !== 'event') {
    return null;
  }
  const event: WireEvent | null = record.event;
  if (event === null || event === undefined) {
    return null;
  }
  const data: WireEventData | null = event.data;
  const message: ChatMessage = new ChatMessage();
  message.seq = event.seq;
  message.time = event.time;
  message.key = 'seq-' + event.seq.toString();

  if (event.type === 'user/message') {
    // 只保留人发的 user 消息；time-context / system-reminder 等注入内容不进列表。
    const source: WireSource | null = data !== null && data !== undefined ? data.source : null;
    if (source !== null && source !== undefined && source.kind !== undefined
      && source.kind.length > 0 && source.kind !== 'user') {
      return null;
    }
    const text: string = partsText(data !== null && data !== undefined ? data.content : null);
    if (text.length === 0) {
      return null;
    }
    message.role = 'user';
    message.text = text;
    return message;
  }

  if (event.type === 'assistant/message') {
    const wireMessage: WireMessage | null = data !== null && data !== undefined ? data.message : null;
    const text: string = partsText(wireMessage !== null && wireMessage !== undefined ? wireMessage.content : null);
    if (text.length === 0) {
      return null;
    }
    message.role = 'assistant';
    message.text = text;
    return message;
  }

  if (event.type === 'tool/call') {
    if (data === null || data === undefined) {
      return null;
    }
    message.role = 'tool';
    message.toolName = data.name ? data.name : 'tool';
    message.text = collapse(data.arguments ? data.arguments : '', 140);
    return message;
  }

  if (event.type === 'tool/result') {
    const wireMessage: WireMessage | null = data !== null && data !== undefined ? data.message : null;
    const text: string = partsText(wireMessage !== null && wireMessage !== undefined ? wireMessage.content : null);
    if (text.length === 0) {
      return null;
    }
    message.role = 'tool-result';
    message.isError = data !== null && data !== undefined && data.isError;
    message.text = collapse(text, 180);
    return message;
  }

  return null;
}

/**
 * 把 session/follow 的 snapshot.records（JSON 反序列化后的对象）映射成 UI 消息。
 * 与 session/events 共用同一套映射，保证 HTTP 回退与 WS 增量的显示一致。
 */
export function recordsToChatMessages(records: Object[] | null): ChatMessage[] {
  const messages: ChatMessage[] = [];
  if (records === null || records === undefined) {
    return messages;
  }
  // 同一个 seq 只保留一次（重放/替换时可能重复）。
  const seen: Set<number> = new Set<number>();
  for (let i = 0; i < records.length; i++) {
    const record: WireRecord = records[i] as WireRecord;
    const event: WireEvent | null = record.event;
    if (event !== null && event !== undefined) {
      if (seen.has(event.seq)) {
        continue;
      }
      seen.add(event.seq);
    }
    const message: ChatMessage | null = recordToMessage(record);
    if (message !== null) {
      messages.push(message);
    }
  }
  if (messages.length > MAX_RENDER_MESSAGES) {
    messages.splice(0, messages.length - MAX_RENDER_MESSAGES);
  }
  return messages;
}

/** 把 session/follow 的一帧 event 映射成 UI 消息；不关心的事件返回 null。 */
export function eventToChatMessage(event: Object | null): ChatMessage | null {
  if (event === null || event === undefined) {
    return null;
  }
  const record: WireRecord = new WireRecord();
  record.type = 'event';
  record.event = event as WireEvent;
  return recordToMessage(record);
}

// ---------------------------------------------------------------- 对页面暴露的 API

export class SessionApi {
  /** POST /h/<hostId>/api/session/list */
  /** 按工作区分组；过滤子代理、空白、已归档会话。 */
  static async listSessionGroups(hostId: string): Promise<SessionGroup[]> {
    const wsValue: Object = await postRpc(hostId, 'workspace/list', new ListArgs());
    const slValue: Object = await postRpc(hostId, 'session/list', new ListArgs());
    const ws: WorkspaceListValue = wsValue as WorkspaceListValue;
    const sl: SessionListValue = slValue as SessionListValue;

    const owner: Map<string, string> = new Map();
    const titles: Map<string, string> = new Map();
    const wsItems: WorkspaceListItem[] | null = ws ? ws.items : null;
    if (wsItems !== null && wsItems !== undefined) {
      for (let i = 0; i < wsItems.length; i++) {
        const w: WorkspaceListItem = wsItems[i];
        const title: string = w.title.length > 0 ? w.title : baseName(w.path);
        titles.set(w.workspaceId, title);
        const ids: string[] | null = w.sessionIds;
        if (ids !== null && ids !== undefined) {
          for (let j = 0; j < ids.length; j++) {
            owner.set(ids[j], w.workspaceId);
          }
        }
      }
    }

    const archived: Set<string> = new Set();
    const archivedIds: string[] | null = ws ? ws.archivedSessionIds : null;
    if (archivedIds !== null && archivedIds !== undefined) {
      for (let i = 0; i < archivedIds.length; i++) {
        archived.add(archivedIds[i]);
      }
    }

    const groups: Map<string, SessionGroup> = new Map();
    const items: SessionListItem[] | null = sl ? sl.items : null;
    if (items !== null && items !== undefined) {
      for (let i = 0; i < items.length; i++) {
        const item: SessionListItem = items[i];
        if (item.sessionId === undefined || item.sessionId.length === 0) {
          continue;
        }
        if (item.origin === 'subagent' || item.blank === true || archived.has(item.sessionId)) {
          continue;
        }
        const wid: string = owner.get(item.sessionId) ?? '';
        let group: SessionGroup | undefined = groups.get(wid);
        if (group === undefined) {
          group = new SessionGroup();
          group.workspaceId = wid;
          group.workspaceTitle = wid.length > 0 ? (titles.get(wid) ?? wid) : '未分组';
          groups.set(wid, group);
        }
        const row: SessionRow = new SessionRow();
        row.sessionId = item.sessionId;
        row.updatedAt = item.updatedAt ? item.updatedAt : 0;
        row.running = item.running === true;
        row.workspaceId = wid;
        row.workspaceTitle = group.workspaceTitle;
        row.origin = item.origin;
        const projections: Projections | null = item.projections;
        if (projections !== null && projections !== undefined) {
          const values: ProjectionValues | null = projections.values;
          if (values !== null && values !== undefined && typeof values.title === 'string' && values.title.length > 0) {
            row.title = values.title;
          }
        }
        group.rows.push(row);
      }
    }

    const result: SessionGroup[] = [];
    groups.forEach((group: SessionGroup) => {
      group.rows.sort((a: SessionRow, b: SessionRow) => b.updatedAt - a.updatedAt);
      result.push(group);
    });
    result.sort((a: SessionGroup, b: SessionGroup) => {
      if (a.workspaceTitle < b.workspaceTitle) {
        return -1;
      }
      return a.workspaceTitle > b.workspaceTitle ? 1 : 0;
    });
    return result;
  }

  static async listSessions(hostId: string): Promise<SessionRow[]> {
    const value: Object = await postRpc(hostId, 'session/list', new ListArgs());
    const payload: SessionListValue = value as SessionListValue;
    const rows: SessionRow[] = [];
    const items: SessionListItem[] | null = payload ? payload.items : null;
    if (items === null || items === undefined) {
      return rows;
    }
    for (let i = 0; i < items.length; i++) {
      const item: SessionListItem = items[i];
      if (item.sessionId === undefined || item.sessionId.length === 0) {
        continue;
      }
      const row: SessionRow = new SessionRow();
      row.sessionId = item.sessionId;
      row.updatedAt = item.updatedAt ? item.updatedAt : 0;
      row.running = item.running === true;
      const projections: Projections | null = item.projections;
      if (projections !== null && projections !== undefined) {
        const values: ProjectionValues | null = projections.values;
        // title 可能是 null（空会话），必须判类型再取 length，否则 .length 会崩。
        if (values !== null && values !== undefined && typeof values.title === 'string' && values.title.length > 0) {
          row.title = values.title;
        }
      }
      rows.push(row);
    }
    return rows;
  }

  /** POST /h/<hostId>/api/session/events：拉最近 maxMessages 条消息（含附带事件）。 */
  static async loadEvents(hostId: string, sessionId: string, maxMessages: number): Promise<SessionEventsPage> {
    const args: PageArgs = new PageArgs();
    args.request.address.sessionId = sessionId;
    args.request.maxMessages = maxMessages;

    const value: Object = await postRpc(hostId, 'session/events', args);
    const payload: EventsValue = value as EventsValue;
    const page: SessionEventsPage = new SessionEventsPage();
    if (payload === null || payload === undefined) {
      return page;
    }
    page.cursor = payload.cursor ? payload.cursor : 0;
    page.hasMore = payload.hasMore === true;

    const records: WireRecord[] | null = payload.records;
    if (records === null || records === undefined) {
      return page;
    }
    page.messages = recordsToChatMessages(records as Object[]);
    return page;
  }

  /** POST /h/<hostId>/api/session/prompt：发一条纯文本，mode=queue。 */
  static async sendPrompt(hostId: string, sessionId: string, text: string): Promise<void> {
    const args: PromptArgs = new PromptArgs();
    args.request.requestId = nextRpcId('session/prompt-request');
    args.request.sessionId = sessionId;
    args.request.mode = 'queue';
    const part: PromptTextPart = new PromptTextPart();
    part.text = text;
    args.request.content = [part];

    const value: Object = await postRpc(hostId, 'session/prompt', args);
    const accepted: PromptValue = value as PromptValue;
    if (accepted === null || accepted === undefined || accepted.accepted !== true) {
      throw new HubApiError(200, '发送未被接受（accepted != true）');
    }
  }
}
