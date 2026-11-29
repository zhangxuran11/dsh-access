import { router } from '@kit.ArkUI';
import { Session } from '../common/Session';
import { ChatMessage, formatTime } from '../common/SessionModels';
import { ChatNavParams } from '../common/NavParams';
import { EVENTS_MAX_MESSAGES, SessionApi, SessionEventsPage } from '../services/SessionApi';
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
  private hostId: string = '';
  private hostName: string = '';
  private sessionId: string = '';
  private timer: number = -1;
  private polling: boolean = false;
  private lastSignature: string = '';
  private pending: ChatMessage[] = [];
  private pendingCounter: number = 0;
  private scroller: Scroller = new Scroller();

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
    this.startPolling();
  }

  onPageShow(): void {
    this.startPolling();
  }

  /** 页面被覆盖/切走时停掉轮询。 */
  onPageHide(): void {
    this.stopPolling();
  }

  aboutToDisappear(): void {
    this.stopPolling();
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
    this.headerSubtitle = (this.hostName.length > 0 ? this.hostName : this.hostId)
      + (page.hasMore ? ' · 只显示最近 ' + page.messages.length.toString() + ' 条' : '');
    if (first || grew) {
      this.scrollToBottom();
    }
  }

  private scrollToBottom(): void {
    setTimeout(() => {
      this.scroller.scrollEdge(Edge.Bottom);
    }, 60);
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

        Button('刷新')
          .fontSize(13)
          .height(32)
          .onClick(() => {
            this.refresh();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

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
          ForEach(this.messages, (message: ChatMessage) => {
            ListItem() {
              Row() {
                Column() {
                  Row() {
                    Text(roleLabel(message.role))
                      .fontSize(11)
                      .fontColor(message.role === 'user' ? '#C9D6FF' : '#7C9CFF')
                    Text(formatTime(message.time))
                      .fontSize(11)
                      .fontColor(message.role === 'user' ? '#C9D6FF' : '#5B6B93')
                      .margin({ left: 8 })
                    if (message.pending) {
                      Text('发送中…')
                        .fontSize(11)
                        .fontColor('#C9D6FF')
                        .margin({ left: 8 })
                    }
                  }
                  .width('100%')
                  .justifyContent(FlexAlign.Start)

                  Text(isToolRole(message.role) && message.toolName.length > 0
                    ? message.toolName + ' · ' + message.text
                    : message.text)
                    .fontSize(isToolRole(message.role) ? 12 : 15)
                    .fontColor(this.textColor(message))
                    .lineHeight(isToolRole(message.role) ? 17 : 22)
                    .textAlign(TextAlign.Start)
                    .width('100%')
                    .margin({ top: 4 })
                    .copyOption(CopyOptions.LocalDevice)
                }
                .alignItems(HorizontalAlign.Start)
                .padding(12)
                .borderRadius(12)
                .backgroundColor(this.bubbleColor(message))
                .constraintSize({ maxWidth: '88%' })
              }
              .width('100%')
              .justifyContent(message.role === 'user' ? FlexAlign.End : FlexAlign.Start)
            }
            .width('100%')
          }, (message: ChatMessage) => message.key)
        }
        .width('100%')
        .layoutWeight(1)
        .margin({ top: 12 })
        .edgeEffect(EdgeEffect.Spring)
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
