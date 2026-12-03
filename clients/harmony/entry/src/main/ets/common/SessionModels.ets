/**
 * 会话相关的 UI 模型：Hub / dsh 的 JSON 只在 services/SessionApi.ets 里解析，
 * 页面只跟这里的类打交道。
 */

/** 会话列表一行（SessionSummary 里 UI 用得到的子集）。 */
export class SessionRow {
  sessionId: string = '';
  /** projections.values.title；冷会话可能没有，页面回落显示 sessionId。 */
  title: string = '';
  /** 毫秒时间戳。 */
  updatedAt: number = 0;
  running: boolean = false;
  /** 所属工作区；空串表示未分组。 */
  workspaceId: string = '';
  workspaceTitle: string = '';
  /** session.list 的 origin；'subagent' 的子代理会话不显示。 */
  origin: string = '';
}

/** 按工作区分组的会话列表。 */
export class SessionGroup {
  workspaceId: string = '';
  workspaceTitle: string = '';
  rows: SessionRow[] = [];
}

/** 会话内容里的一条消息。工具调用只保留工具名 + 一行摘要，不做完整渲染。 */
export class ChatMessage {
  /** ForEach 的 key：服务端消息用 seq，本地乐观消息用 pending- 前缀。 */
  key: string = '';
  /** user | assistant | tool | tool-result */
  role: string = 'assistant';
  text: string = '';
  /** 毫秒时间戳。 */
  time: number = 0;
  /** 服务端事件 seq；本地乐观消息为 0。 */
  seq: number = 0;
  /** 本地已追加、服务端事件里还没出现。 */
  pending: boolean = false;
  toolName: string = '';
  isError: boolean = false;
}

function pad2(value: number): string {
  return value < 10 ? '0' + value.toString() : value.toString();
}

/** 把毫秒时间戳格式化成 MM-DD HH:mm；0 / 非法值返回空串。 */
export function formatTime(ms: number): string {
  if (ms <= 0) {
    return '';
  }
  const date = new Date(ms);
  return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
    + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}
