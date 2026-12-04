import { router } from '@kit.ArkUI';
import { Session } from '../common/Session';
import { ChatMessage, formatTime } from '../common/SessionModels';
import { ChatNavParams, NativeViewNavParams } from '../common/NavParams';
import { EVENTS_MAX_MESSAGES, SessionApi, SessionEventsPage, eventToChatMessage, recordsToChatMessages } from '../services/SessionApi';
import { MuxClient, MuxEvent } from '../services/MuxClient';
import { ApprovalApi, ApprovalItem } from '../services/ApprovalApi';
import { ApprovalMonitor, ApprovalWatcher } from '../services/ApprovalMonitor';
import { HubApiError } from '../services/HubApi';

/** 轮询间隔：每 2 秒重新拉一次 session/events（页面隐藏时停）。 */
const POLL_INTERVAL_MS: number = 2000;

function roleLabel(role: string): string {
  if (role === 'user') {
    return '我';
  }
  if (role === 'assistant') {
    return '助手';
  }
  if (role === 'tool') {
    return '工具调用';
  }
  if (role === 'tool-result') {
    return '工具结果';
  }
  return role;
}

function isToolRole(role: string): boolean {
  return role === 'tool' || role === 'tool-result';
}

/** 列表里的一项：普通消息，或一组可折叠的 AI 过程。 */
class ChatEntry {
  kind: string = 'message';
  key: string = '';
  message: ChatMessage = new ChatMessage();
  tools: ChatMessage[] = [];
}

/**
 * 会话内容页：POST /h/<hostId>/api/session/events 拉历史，POST session/prompt 发消息。
 *
 * 轮询用 setInterval(2s)，onPageHide / aboutToDisappear 时停止；
 * 每次整页重拉后按 seq 与本地乐观消息合并（发送成功先本地追加，服务端事件到达后替换）。
 */
@Entry
@Component
struct Chat {
  @State messages: ChatMessage[] = [];
  @State loading: boolean = true;
  @State errorText: string = '';
  @State input: string = '';
  @State sending: boolean = false;
  @State headerTitle: string = '会话';
  @State headerSubtitle: string = '';
  /** 当前待决审批（Host 上所有会话；有就显示在顶部）。 */
  @State approvals: ApprovalItem[] = [];
  /** 正在提交的审批 id / 决定；非空时按钮进入 loading 并禁用。 */
  @State decidingId: string = '';
  @State decidingDecision: string = '';
  @State decideError: string = '';
  private hostId: string = '';
  private hostName: string = '';
  private sessionId: string = '';
  private timer: number = -1;
  private polling: boolean = false;
  /** 应用级审批轮询的订阅；null 表示还没订阅。 */
  private approvalsWatcher: ApprovalWatcher | null = null;
  /** 当前 WS 多路复用客户端；null 表示正在走 HTTP 轮询。 */
  private mux: MuxClient | null = null;
  /** WS 已 open 且订阅帧已发出。 */
  private streaming: boolean = false;
  /** assistant-stream 增量草稿（收到 durable assistant/message 后丢弃）。 */
  private draftKey: string = '';
  private draftAttempt: string = '';
  private draftText: string = '';
  /** 已经从 WS 增量合并进来的 seq，避免与快照/HTTP 结果重复。 */
  private streamSeqs: Set<number> = new Set<number>();
  private lastSignature: string = '';
  private pending: ChatMessage[] = [];
  private pendingCounter: number = 0;
  private scroller: Scroller = new Scroller();
  @State entries: ChatEntry[] = [];
  @State hasMore: boolean = false;
  @State loadingOlder: boolean = false;
  @State expandedProcess: Set<string> = new Set();
  private firstVisibleIndex: number = 0;
  private initialized: boolean = false;

  aboutToAppear(): void {
    const raw: Object = router.getParams();
    const params: ChatNavParams = raw ? raw as ChatNavParams : new ChatNavParams();
    this.hostId = params.hostId ? params.hostId : '';
    this.hostName = params.hostName ? params.hostName : '';
    this.sessionId = params.sessionId ? params.sessionId : '';
    const title: string = params.title ? params.title : '';
    this.headerTitle = title.length > 0 ? title : '会话';
    this.headerSubtitle = this.hostName.length > 0 ? this.hostName : this.hostId;
    this.refresh();
    this.startApprovals();
    ApprovalMonitor.setVisibleHost(this.hostId);
    this.startPolling();
    // 先保证 HTTP 内容可见，再尝试 WS；WS 成功后停掉轮询。
    this.startStreaming();
  }

  onPageShow(): void {
    this.startPolling();
    this.startApprovals();
    ApprovalMonitor.setVisibleHost(this.hostId);
    this.startStreaming();
  }

  /** 页面被覆盖/切走时停掉轮询与 WS。 */
  onPageHide(): void {
    this.stopPolling();
    this.stopStreaming();
    this.stopApprovals();
    ApprovalMonitor.setVisibleHost('');
  }

  aboutToDisappear(): void {
    this.stopPolling();
    this.stopStreaming();
    this.stopApprovals();
    ApprovalMonitor.setVisibleHost('');
  }

  private startPolling(): void {
    if (this.timer !== -1) {
      return;
    }
    this.timer = setInterval(() => {
      this.refresh();
    }, POLL_INTERVAL_MS);
  }

  private stopPolling(): void {
    if (this.timer !== -1) {
      clearInterval(this.timer);
      this.timer = -1;
    }
  }

  // -------------------------------------------------------------- WS 流式

  /** 建一条 mux 连接并订阅 session/follow；失败由 MuxClient 发 down，页面回退轮询。 */
  private startStreaming(): void {
    if (this.hostId.length === 0 || this.sessionId.length === 0) {
      return;
    }
    if (this.mux !== null) {
      return;
    }
    const client: MuxClient = new MuxClient(this.hostId, this.sessionId, (event: MuxEvent) => {
      this.handleMuxEvent(event);
    });
    this.mux = client;
    client.start();
  }

  private stopStreaming(): void {
    const client: MuxClient | null = this.mux;
    this.mux = null;
    this.streaming = false;
    this.dropDraft();
    if (client !== null) {
      client.stop();
    }
  }

  private handleMuxEvent(event: MuxEvent): void {
    if (event.kind === 'open') {
      this.streaming = true;
      // WS 已连上：停掉 2s 轮询，改由增量帧驱动。
      this.stopPolling();
      return;
    }
    if (event.kind === 'down') {
      // 任何断开/失败：保留已有消息，立刻恢复 2s 轮询，避免空白页。
      this.streaming = false;
      this.mux = null;
      this.dropDraft();
      this.startPolling();
      if (this.messages.length === 0) {
        // 首帧还没到就失败：立刻补一拍 HTTP，不必等 2s。
        this.refresh();
      }
      return;
    }
    if (event.kind === 'snapshot') {
      this.streaming = true;
      this.stopPolling();
      this.applySnapshot(event);
      return;
    }
    if (event.kind === 'event') {
      this.applyStreamEvent(event.event);
      return;
    }
    if (event.kind === 'assistant-start') {
      // 先记 attempt，等第一段正文再建气泡，避免闪现空消息。
      this.draftAttempt = event.attemptId;
      return;
    }
    if (event.kind === 'assistant-chunk') {
      this.appendDraft(event.attemptId, event.text);
      return;
    }
    if (event.kind === 'assistant-end') {
      if (event.outcome === 'abandoned') {
        this.dropDraft();
      }
      return;
    }
  }

  /** 用 follow 的 opening snapshot 重画整页（与 HTTP 页同一套映射）。 */
  private applySnapshot(event: MuxEvent): void {
    const page: SessionEventsPage = new SessionEventsPage();
    page.messages = recordsToChatMessages(event.records);
    page.cursor = event.cursor;
    page.hasMore = event.hasMore;
    this.streamSeqs = new Set<number>();
    for (let i = 0; i < page.messages.length; i++) {
      const message: ChatMessage = page.messages[i];
      if (message.seq > 0) {
        this.streamSeqs.add(message.seq);
      }
    }
    this.dropDraft();
    this.loading = false;
    this.errorText = '';
    this.applyPage(page, this.messages.length === 0);
  }

  /** 单条 durable event 增量合并；assistant/message 到达时用最终文本替换草稿。 */
  private applyStreamEvent(rawEvent: Object | null): void {
    const message: ChatMessage | null = eventToChatMessage(rawEvent);
    if (message === null) {
      return;
    }
    if (message.seq > 0 && this.streamSeqs.has(message.seq)) {
      return;
    }
    if (message.seq > 0) {
      this.streamSeqs.add(message.seq);
    }
    if (message.role === 'assistant') {
      this.dropDraft();
    }
    if (message.role === 'user') {
      // 服务端已落库的 user/message 到达：清掉本地乐观 echo，避免重复气泡。
      this.pending = this.pending.filter((item: ChatMessage) =>
        !(item.role === 'user' && item.text === message.text));
      this.messages = this.messages.filter((item: ChatMessage) =>
        !(item.pending && item.role === 'user' && item.text === message.text));
    this.rebuildEntries();
    }
    this.messages = this.messages.concat([message]);
    this.rebuildEntries();
    this.loading = false;
    this.errorText = '';
    this.scrollToBottom();
  }

  /** 追加 assistant text-delta 到草稿气泡（只更新草稿那一条）。 */
  private appendDraft(attemptId: string, text: string): void {
    if (text.length === 0) {
      return;
    }
    if (this.draftKey.length === 0 || this.draftAttempt !== attemptId) {
      this.dropDraft();
      this.draftAttempt = attemptId;
      this.draftKey = 'stream-' + attemptId;
      this.draftText = '';
    }
    this.draftText = this.draftText + text;
    const key: string = this.draftKey;
    const next: ChatMessage[] = [];
    let found: boolean = false;
    for (let i = 0; i < this.messages.length; i++) {
      const current: ChatMessage = this.messages[i];
      if (current.key !== key) {
        next.push(current);
        continue;
      }
      const updated: ChatMessage = new ChatMessage();
      updated.key = key;
      updated.role = 'assistant';
      updated.text = this.draftText;
      updated.time = current.time;
      updated.seq = -1;
      next.push(updated);
      found = true;
    }
    if (!found) {
      const draft: ChatMessage = new ChatMessage();
      draft.key = key;
      draft.role = 'assistant';
      draft.text = this.draftText;
      draft.time = Date.now();
      draft.seq = -1;
      next.push(draft);
    }
    this.messages = next;
    this.rebuildEntries();
    this.scrollToBottom();
  }

  private dropDraft(): void {
    if (this.draftKey.length === 0) {
      return;
    }
    const key: string = this.draftKey;
    this.draftKey = '';
    this.draftAttempt = '';
    this.draftText = '';
    this.messages = this.messages.filter((item: ChatMessage) => item.key !== key);
    this.rebuildEntries();
  }

  private refresh(): void {
    if (this.hostId.length === 0 || this.sessionId.length === 0) {
      this.loading = false;
      this.errorText = '缺少主机或会话参数，请返回重新进入';
      return;
    }
    if (this.polling) {
      // 上一轮还没回来（弱网/大历史），跳过这一拍，避免请求堆积。
      return;
    }
    this.polling = true;
    const first: boolean = this.loading;
    SessionApi.loadEvents(this.hostId, this.sessionId, EVENTS_MAX_MESSAGES)
      .then((page: SessionEventsPage) => {
        this.errorText = '';
        // WS 已接管且已有内容时，忽略这拍 HTTP 结果，避免覆盖正在追加的流式消息。
        if (this.streaming && this.messages.length > 0 && !first) {
          return;
        }
        this.applyPage(page, first);
      })
      .catch((error: HubApiError) => {
        // 轮询期间的偶发失败不打断已有内容，只显示在错误条上。
        this.errorText = error.message;
        if (error.code === 401) {
          Session.clear();
          this.stopPolling();
        }
      })
      .finally(() => {
        this.polling = false;
        this.loading = false;
      });
  }

  /**
   * 订阅应用级审批轮询（ApprovalMonitor），不再在这个页面里单独发 HTTP。
   * 监控器每 3s 拉一次该主机全部待决审批；本页只负责渲染和提交决定。
   */
  private startApprovals(): void {
    if (this.hostId.length === 0) {
      return;
    }
    ApprovalMonitor.addHost(this.hostId, this.hostName);
    if (this.approvalsWatcher === null) {
      this.approvalsWatcher = new ApprovalWatcher((hostId: string, items: ApprovalItem[]) => {
        if (hostId !== this.hostId) {
          return;
        }
        this.approvals = items;
        if (items.length === 0) {
          this.decideError = '';
        }
      });
      ApprovalMonitor.addWatcher(this.approvalsWatcher);
    }
    this.approvals = ApprovalMonitor.latestOf(this.hostId);
  }

  private stopApprovals(): void {
    const watcher: ApprovalWatcher | null = this.approvalsWatcher;
    this.approvalsWatcher = null;
    ApprovalMonitor.removeWatcher(watcher);
  }

  /** 提交审批；loader 防止重复点击，409/404 都当作“已处理”刷新列表。 */
  private decide(approval: ApprovalItem, decision: string): void {
    if (this.decidingId.length > 0) {
      return;
    }
    this.decidingId = approval.id;
    this.decidingDecision = decision;
    this.decideError = '';
    ApprovalApi.decide(this.hostId, approval.id, decision)
      .then(() => {
        this.approvals = this.approvals.filter((item: ApprovalItem) => item.id !== approval.id);
        ApprovalMonitor.refreshNow(this.hostId);
      })
      .catch((error: HubApiError) => {
        if (error.code === 401) {
          Session.clear();
          this.stopPolling();
          this.decideError = '登录已过期，请重新登录';
          return;
        }
        if (error.code === 409 || error.code === 404) {
          // 另一端已经作答 / 已超时：直接刷新，不把旧卡片留在屏幕上。
          this.approvals = this.approvals.filter((item: ApprovalItem) => item.id !== approval.id);
          ApprovalMonitor.refreshNow(this.hostId);
        } else {
          this.decideError = '审批失败：' + error.message;
        }
      })
      .finally(() => {
        this.decidingId = '';
        this.decidingDecision = '';
      });
  }

  private isDeciding(approvalId: string, decision: string): boolean {
    return this.decidingId === approvalId && this.decidingDecision === decision;
  }

  private remainingLabel(expiresAt: number): string {
    if (expiresAt <= 0) {
      return '';
    }
    const seconds: number = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
    return seconds > 0 ? seconds.toString() + 's' : '即将超时';
  }

  /** 服务端整页 + 本地乐观消息合并成列表（按 seq 去重已在 SessionApi 做）。 */
  private applyPage(page: SessionEventsPage, first: boolean): void {
    const kept: ChatMessage[] = [];
    for (let i = 0; i < this.pending.length; i++) {
      const pendingMessage: ChatMessage = this.pending[i];
      let matched: boolean = false;
      for (let j = 0; j < page.messages.length; j++) {
        const durable: ChatMessage = page.messages[j];
        if (durable.role === 'user' && durable.text === pendingMessage.text) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        kept.push(pendingMessage);
      }
    }
    this.pending = kept;

    const merged: ChatMessage[] = [];
    for (let i = 0; i < page.messages.length; i++) {
      merged.push(page.messages[i]);
    }
    for (let i = 0; i < kept.length; i++) {
      merged.push(kept[i]);
    }

    const signature: string = merged.length.toString() + ':' + page.cursor.toString()
      + ':' + page.messages.length.toString();
    if (signature === this.lastSignature) {
      return;
    }
    const grew: boolean = merged.length > this.messages.length;
    this.lastSignature = signature;
    this.messages = merged;
    this.hasMore = page.hasMore;
    this.rebuildEntries();
    // HTTP 页的 seq 集合也登记下来，WS 增量到达时据此去重。
    this.streamSeqs = new Set<number>();
    for (let i = 0; i < merged.length; i++) {
      const item: ChatMessage = merged[i];
      if (item.seq > 0) {
        this.streamSeqs.add(item.seq);
      }
    }
    this.headerSubtitle = (this.hostName.length > 0 ? this.hostName : this.hostId)
      + (page.hasMore ? ' · 只显示最近 ' + page.messages.length.toString() + ' 条' : '');
    if (first || grew) {
      this.scrollToBottom();
    }
    setTimeout(() => {
      this.initialized = true;
    }, 800);
  }

  private rebuildEntries(): void {
    const list: ChatEntry[] = [];
    for (let i = 0; i < this.messages.length; i++) {
      const message: ChatMessage = this.messages[i];
      if (isToolRole(message.role)) {
        let last: ChatEntry | null = list.length > 0 ? list[list.length - 1] : null;
        if (last !== null && last.kind === 'process') {
          last.tools.push(message);
        } else {
          const entry: ChatEntry = new ChatEntry();
          entry.kind = 'process';
          entry.key = 'process-' + message.key;
          entry.tools.push(message);
          list.push(entry);
        }
      } else {
        const entry: ChatEntry = new ChatEntry();
        entry.kind = 'message';
        entry.key = message.key;
        entry.message = message;
        list.push(entry);
      }
    }
    this.entries = list;
  }

  private toggleProcess(key: string): void {
    const next: Set<string> = new Set();
    this.expandedProcess.forEach((item: string) => {
      if (item !== key) {
        next.add(item);
      }
    });
    if (!this.expandedProcess.has(key)) {
      next.add(key);
    }
    this.expandedProcess = next;
  }

  /** 上滑到顶：按 beforeSeq 拉更早的历史，拼到列表前面。 */
  private loadOlder(): void {
    if (!this.hasMore || this.loadingOlder || this.messages.length === 0) {
      return;
    }
    let oldest: number = 0;
    for (let i = 0; i < this.messages.length; i++) {
      if (this.messages[i].seq > 0) {
        oldest = this.messages[i].seq;
        break;
      }
    }
    if (oldest <= 0) {
      this.hasMore = false;
      return;
    }
    this.loadingOlder = true;
    const beforeCount: number = this.messages.length;
    SessionApi.loadEvents(this.hostId, this.sessionId, EVENTS_MAX_MESSAGES, oldest)
      .then((page: SessionEventsPage) => {
        const merged: ChatMessage[] = [];
        const seen: Set<string> = new Set();
        for (let i = 0; i < page.messages.length; i++) {
          const item: ChatMessage = page.messages[i];
          if (!seen.has(item.key)) {
            seen.add(item.key);
            merged.push(item);
          }
        }
        for (let i = 0; i < this.messages.length; i++) {
          const item: ChatMessage = this.messages[i];
          if (!seen.has(item.key)) {
            seen.add(item.key);
            merged.push(item);
          }
        }
        const added: number = merged.length - beforeCount;
        this.messages = merged;
        this.hasMore = page.hasMore;
        this.rebuildEntries();
        this.headerSubtitle = (this.hostName.length > 0 ? this.hostName : this.hostId)
          + (this.hasMore ? ' · 上滑加载更早' : ' · 已加载全部');
        if (added > 0) {
          setTimeout(() => {
            this.scroller.scrollToIndex(this.firstVisibleIndex + added, false, ScrollAlign.START);
          }, 30);
        }
      })
      .catch((error: HubApiError) => {
        this.errorText = error.message;
      })
      .finally(() => {
        this.loadingOlder = false;
      });
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 60);
  }

  /** 打开 ArkWeb 内嵌的原生视图（hub 的 /h/<hostId>/）。 */
  private openNativeView(): void {
    if (this.hostId.length === 0) {
      this.errorText = '缺少 hostId，无法打开原生视图';
      return;
    }
    const params: NativeViewNavParams = new NativeViewNavParams();
    params.hostId = this.hostId;
    params.hostName = this.hostName;
    router.pushUrl({ url: 'pages/NativeView', params: params });
  }

  private send(): void {
    const text: string = this.input.trim();
    if (text.length === 0 || this.sending) {
      return;
    }
    if (this.hostId.length === 0 || this.sessionId.length === 0) {
      this.errorText = '缺少主机或会话参数，无法发送';
      return;
    }
    this.sending = true;
    this.errorText = '';

    this.pendingCounter++;
    const echo: ChatMessage = new ChatMessage();
    echo.key = 'pending-' + this.pendingCounter.toString() + '-' + Date.now().toString();
    echo.role = 'user';
    echo.text = text;
    echo.time = Date.now();
    echo.pending = true;
    this.pending.push(echo);
    this.messages = this.messages.concat([echo]);
    this.input = '';
    this.scrollToBottom();

    SessionApi.sendPrompt(this.hostId, this.sessionId, text)
      .then(() => {
        // 给服务端一点落库时间，再主动拉一拍（轮询本来也会在 2s 内到）。
        // WS 实时模式下这一拍会被 refresh() 的 streaming 判断忽略。
        setTimeout(() => {
          this.refresh();
        }, 500);
      })
      .catch((error: HubApiError) => {
        this.pending = this.pending.filter((item: ChatMessage) => item.key !== echo.key);
        this.messages = this.messages.filter((item: ChatMessage) => item.key !== echo.key);
        this.input = text;
        this.errorText = '发送失败：' + error.message;
      })
      .finally(() => {
        this.sending = false;
      });
  }

  private bubbleColor(message: ChatMessage): string {
    if (message.role === 'user') {
      return '#2B4CFF';
    }
    if (isToolRole(message.role)) {
      return '#10182B';
    }
    return '#141B31';
  }

  private textColor(message: ChatMessage): string {
    if (message.role === 'user') {
      return '#F4F7FF';
    }
    if (message.role === 'tool-result' && message.isError) {
      return '#FF8D8D';
    }
    if (isToolRole(message.role)) {
      return '#94A0BD';
    }
    return '#E8ECF7';
  }

  build() {
    Column() {
      // 顶部：返回 + 标题 + 刷新
      Row() {
        Text('‹')
          .fontSize(30)
          .fontColor('#E8ECF7')
          .width(32)
          .onClick(() => {
            this.stopPolling();
            router.back();
          })
        Column() {
          Text(this.headerTitle)
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor('#E8ECF7')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          Text(this.headerSubtitle)
            .fontSize(11)
            .fontColor('#94A0BD')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 4 })

        Button('原生视图')
          .fontSize(12)
          .height(32)
          .margin({ left: 6 })
          .backgroundColor('#2B4CFF')
          .fontColor('#F4F7FF')
          .onClick(() => {
            this.openNativeView();
          })

        Button('刷新')
          .fontSize(13)
          .height(32)
          .margin({ left: 6 })
          .onClick(() => {
            if (this.streaming) {
              // 实时模式下重新订阅一次，服务端会重发 opening snapshot。
              this.stopStreaming();
              this.startStreaming();
            } else {
              this.refresh();
            }
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      // 审批卡：有待决请求才占空间；按钮带 loading，提交中全部禁用。
      if (this.approvals.length > 0) {
        Column({ space: 8 }) {
          ForEach(this.approvals, (approval: ApprovalItem) => {
            Column() {
              Row() {
                Text('审批')
                  .fontSize(11)
                  .fontColor('#0B1020')
                  .backgroundColor('#FFC46B')
                  .borderRadius(6)
                  .padding({ left: 6, right: 6, top: 2, bottom: 2 })
                Text(approval.tool)
                  .fontSize(12)
                  .fontColor('#FFC46B')
                  .margin({ left: 8 })
                  .maxLines(1)
                  .textOverflow({ overflow: TextOverflow.Ellipsis })
                  .layoutWeight(1)
                Text(this.remainingLabel(approval.expiresAt))
                  .fontSize(11)
                  .fontColor('#5B6B93')
              }
              .width('100%')
              .alignItems(VerticalAlign.Center)

              Text(approval.reason.length > 0 ? approval.reason : '该操作需要你的确认')
                .fontSize(14)
                .fontColor('#E8ECF7')
                .lineHeight(20)
                .width('100%')
                .margin({ top: 8 })
                .maxLines(4)
                .textOverflow({ overflow: TextOverflow.Ellipsis })

              Row({ space: 8 }) {
                Button() {
                  Row() {
                    if (this.isDeciding(approval.id, 'deny')) {
                      LoadingProgress()
                        .width(14)
                        .height(14)
                        .color('#FFB4B4')
                        .margin({ right: 6 })
                    }
                    Text(this.isDeciding(approval.id, 'deny') ? '处理中…' : '拒绝')
                      .fontSize(14)
                      .fontColor('#FF8D8D')
                  }
                  .justifyContent(FlexAlign.Center)
                }
                .layoutWeight(1)
                .height(38)
                .backgroundColor('#2A1A24')
                .borderRadius(9)
                .enabled(this.decidingId.length === 0)
                .onClick(() => {
                  this.decide(approval, 'deny');
                })

                Button() {
                  Row() {
                    if (this.isDeciding(approval.id, 'allow')) {
                      LoadingProgress()
                        .width(14)
                        .height(14)
                        .color('#FFFFFF')
                        .margin({ right: 6 })
                    }
                    Text(this.isDeciding(approval.id, 'allow') ? '处理中…' : '允许')
                      .fontSize(14)
                      .fontColor('#F4F7FF')
                  }
                  .justifyContent(FlexAlign.Center)
                }
                .layoutWeight(1)
                .height(38)
                .backgroundColor('#2B4CFF')
                .borderRadius(9)
                .enabled(this.decidingId.length === 0)
                .onClick(() => {
                  this.decide(approval, 'allow');
                })
              }
              .width('100%')
              .margin({ top: 10 })
            }
            .width('100%')
            .padding(12)
            .borderRadius(12)
            .backgroundColor('#141B31')
            .border({ width: 1, color: '#2A3554' })
          }, (approval: ApprovalItem) => approval.id)
        }
        .width('100%')
        .margin({ top: 12 })
      }

      if (this.decideError.length > 0) {
        Text(this.decideError)
          .fontSize(12)
          .fontColor('#FF8D8D')
          .width('100%')
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 6 })
      }

      if (this.loading) {
        Column() {
          LoadingProgress()
            .width(48)
            .height(48)
            .color('#7C9CFF')
          Text('加载会话内容…')
            .fontSize(14)
            .fontColor('#94A0BD')
            .margin({ top: 12 })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else if (this.messages.length === 0) {
        Column() {
          Text(this.errorText.length > 0 ? this.errorText : '这个会话还没有消息')
            .fontSize(15)
            .fontColor(this.errorText.length > 0 ? '#FF8D8D' : '#94A0BD')
            .textAlign(TextAlign.Center)
          Text('在下面输入框发一条试试')
            .fontSize(12)
            .fontColor('#5B6B93')
            .margin({ top: 8 })
          if (this.errorText.length > 0) {
            Button('重试')
              .height(40)
              .margin({ top: 16 })
              .onClick(() => {
                this.loading = true;
                this.refresh();
              })
          }
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else {
        List({ space: 8, scroller: this.scroller }) {
          if (this.hasMore) {
            ListItem() {
              Row() {
                if (this.loadingOlder) {
                  LoadingProgress()
                    .width(16)
                    .height(16)
                    .color('#7C9CFF')
                }
                Text(this.loadingOlder ? '加载更早消息…' : '上滑加载更早消息')
                  .fontSize(12)
                  .fontColor('#5B6B93')
                  .margin({ left: 6 })
              }
              .width('100%')
              .justifyContent(FlexAlign.Center)
              .padding({ top: 8, bottom: 8 })
            }
            .width('100%')
          }

          ForEach(this.entries, (entry: ChatEntry) => {
            if (entry.kind === 'process') {
              ListItem() {
                Column() {
                  Row() {
                    Text(this.expandedProcess.has(entry.key) ? '▾' : '▸')
                      .fontSize(12)
                      .fontColor('#7C9CFF')
                    Text('AI 过程 · ' + entry.tools.length.toString() + ' 步')
                      .fontSize(12)
                      .fontColor('#7C9CFF')
                      .margin({ left: 6 })
                      .layoutWeight(1)
                    Text(this.expandedProcess.has(entry.key) ? '收起' : '展开')
                      .fontSize(11)
                      .fontColor('#5B6B93')
                  }
                  .width('100%')
                  .onClick(() => {
                    this.toggleProcess(entry.key);
                  })

                  if (this.expandedProcess.has(entry.key)) {
                    ForEach(entry.tools, (tool: ChatMessage) => {
                      Text((tool.toolName.length > 0 ? tool.toolName + ' · ' : '') + tool.text)
                        .fontSize(12)
                        .fontColor('#94A0BD')
                        .lineHeight(17)
                        .width('100%')
                        .margin({ top: 6 })
                    }, (tool: ChatMessage) => tool.key)
                  }
                }
                .width('100%')
                .padding(12)
                .borderRadius(12)
                .backgroundColor('#10182B')
              }
              .width('100%')
            } else {
              ListItem() {
                Row() {
                  Column() {
                    Row() {
                      Text(roleLabel(entry.message.role))
                        .fontSize(11)
                        .fontColor(entry.message.role === 'user' ? '#C9D6FF' : '#7C9CFF')
                      Text(formatTime(entry.message.time))
                        .fontSize(11)
                        .fontColor(entry.message.role === 'user' ? '#C9D6FF' : '#5B6B93')
                        .margin({ left: 8 })
                      if (entry.message.pending) {
                        Text('发送中…')
                          .fontSize(11)
                          .fontColor('#C9D6FF')
                          .margin({ left: 8 })
                      }
                    }
                    .width('100%')
                    .justifyContent(FlexAlign.Start)

                    Text(entry.message.text)
                      .fontSize(15)
                      .fontColor(this.textColor(entry.message))
                      .lineHeight(22)
                      .textAlign(TextAlign.Start)
                      .width('100%')
                      .margin({ top: 4 })
                      .copyOption(CopyOptions.LocalDevice)
                  }
                  .alignItems(HorizontalAlign.Start)
                  .padding(12)
                  .borderRadius(12)
                  .backgroundColor(this.bubbleColor(entry.message))
                  .constraintSize({ maxWidth: '88%' })
                }
                .width('100%')
                .justifyContent(entry.message.role === 'user' ? FlexAlign.End : FlexAlign.Start)
              }
              .width('100%')
            }
          }, (entry: ChatEntry) => entry.key)
        }
        .width('100%')
        .layoutWeight(1)
        .margin({ top: 12 })
        .edgeEffect(EdgeEffect.Spring)
        .onScrollIndex((start: number) => {
          this.firstVisibleIndex = start;
        })
        .onReachStart(() => {
          if (this.initialized) {
            this.loadOlder();
          }
        })
      }

      if (this.errorText.length > 0 && this.messages.length > 0) {
        Text(this.errorText)
          .fontSize(12)
          .fontColor('#FF8D8D')
          .width('100%')
          .maxLines(2)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 6 })
      }

      // 输入区
      Row() {
        TextInput({ placeholder: '给这个会话发一条…', text: this.input })
          .layoutWeight(1)
          .height(44)
          .backgroundColor('#141B31')
          .fontColor('#E8ECF7')
          .placeholderColor('#5B6B93')
          .borderRadius(10)
          .padding({ left: 12, right: 12 })
          .onChange((value: string) => {
            this.input = value;
          })
          .onSubmit(() => {
            this.send();
          })

        Button(this.sending ? '发送中…' : '发送')
          .height(44)
          .fontSize(15)
          .margin({ left: 8 })
          .enabled(!this.sending && this.input.trim().length > 0)
          .onClick(() => {
            this.send();
          })
      }
      .width('100%')
      .margin({ top: 10 })
      .alignItems(VerticalAlign.Center)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 16, right: 16, top: 48, bottom: 20 })
    .backgroundColor('#0B1020')
  }
}
