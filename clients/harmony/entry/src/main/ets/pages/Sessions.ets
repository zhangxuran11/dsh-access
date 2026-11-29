import { router } from '@kit.ArkUI';
import { Session } from '../common/Session';
import { formatTime, SessionRow } from '../common/SessionModels';
import { ChatNavParams, HostNavParams } from '../common/NavParams';
import { SessionApi } from '../services/SessionApi';
import { HubApiError } from '../services/HubApi';

/**
 * 会话列表页：POST /h/<hostId>/api/session/list，渲染 value.items。
 * 点一行 -> 会话内容页（pages/Chat）。
 */
@Entry
@Component
struct Sessions {
  @State rows: SessionRow[] = [];
  @State loading: boolean = true;
  @State errorText: string = '';
  private hostId: string = '';
  private hostName: string = '';

  aboutToAppear(): void {
    const raw: Object = router.getParams();
    const params: HostNavParams = raw ? raw as HostNavParams : new HostNavParams();
    this.hostId = params.hostId ? params.hostId : '';
    this.hostName = params.hostName ? params.hostName : '';
  }

  /** 首次进入和从会话内容页返回时都重拉一次列表。 */
  onPageShow(): void {
    this.refresh();
  }

  private refresh(): void {
    if (this.hostId.length === 0) {
      this.loading = false;
      this.errorText = '缺少 hostId，请返回主机列表重新进入';
      return;
    }
    this.loading = true;
    this.errorText = '';
    SessionApi.listSessions(this.hostId)
      .then((rows: SessionRow[]) => {
        this.rows = rows;
      })
      .catch((error: HubApiError) => {
        this.errorText = error.message;
        if (error.code === 401) {
          Session.clear();
        }
      })
      .finally(() => {
        this.loading = false;
      });
  }

  private openChat(row: SessionRow): void {
    const params: ChatNavParams = new ChatNavParams();
    params.hostId = this.hostId;
    params.hostName = this.hostName;
    params.sessionId = row.sessionId;
    params.title = row.title.length > 0 ? row.title : row.sessionId;
    router.pushUrl({ url: 'pages/Chat', params: params });
  }

  private titleOf(row: SessionRow): string {
    return row.title.length > 0 ? row.title : row.sessionId;
  }

  private subtitleOf(row: SessionRow): string {
    const parts: string[] = [];
    const time: string = formatTime(row.updatedAt);
    if (time.length > 0) {
      parts.push('更新于 ' + time);
    }
    if (row.running) {
      parts.push('运行中');
    }
    return parts.join(' · ');
  }

  build() {
    Column() {
      Row() {
        Text('‹')
          .fontSize(30)
          .fontColor('#E8ECF7')
          .width(32)
          .onClick(() => {
            router.back();
          })
        Column() {
          Text('会话')
            .fontSize(24)
            .fontWeight(FontWeight.Bold)
            .fontColor('#E8ECF7')
          Text(this.hostName.length > 0 ? this.hostName : this.hostId)
            .fontSize(12)
            .fontColor('#94A0BD')
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 4 })

        Button('刷新')
          .fontSize(14)
          .height(36)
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
          Text('加载会话列表…')
            .fontSize(14)
            .fontColor('#94A0BD')
            .margin({ top: 12 })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else if (this.errorText.length > 0) {
        Column() {
          Text(this.errorText)
            .fontSize(15)
            .fontColor('#FF8D8D')
            .textAlign(TextAlign.Center)
          Button('重试')
            .height(40)
            .margin({ top: 16 })
            .onClick(() => {
              this.refresh();
            })
          Button('返回主机列表')
            .height(40)
            .margin({ top: 8 })
            .backgroundColor('#141B31')
            .fontColor('#E8ECF7')
            .onClick(() => {
              router.back();
            })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else if (this.rows.length === 0) {
        Column() {
          Text('这个主机还没有会话')
            .fontSize(16)
            .fontColor('#94A0BD')
          Text('先在本机 dsh 里开一个会话，再回来刷新')
            .fontSize(12)
            .fontColor('#5B6B93')
            .textAlign(TextAlign.Center)
            .margin({ top: 8 })
          Button('刷新')
            .height(40)
            .margin({ top: 16 })
            .onClick(() => {
              this.refresh();
            })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else {
        List({ space: 10 }) {
          ForEach(this.rows, (row: SessionRow) => {
            ListItem() {
              Row() {
                Column() {
                  Text(this.titleOf(row))
                    .fontSize(17)
                    .fontWeight(FontWeight.Medium)
                    .fontColor('#E8ECF7')
                    .maxLines(2)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .width('100%')
                  Text(this.subtitleOf(row))
                    .fontSize(12)
                    .fontColor('#94A0BD')
                    .margin({ top: 4 })
                    .width('100%')
                  Text(row.sessionId)
                    .fontSize(11)
                    .fontColor('#5B6B93')
                    .margin({ top: 2 })
                    .width('100%')
                }
                .alignItems(HorizontalAlign.Start)
                .layoutWeight(1)

                Text('›')
                  .fontSize(22)
                  .fontColor('#5B6B93')
                  .margin({ left: 8 })
              }
              .width('100%')
              .padding(14)
              .borderRadius(12)
              .backgroundColor('#141B31')
              .onClick(() => {
                this.openChat(row);
              })
            }
          }, (row: SessionRow) => row.sessionId)
        }
        .width('100%')
        .layoutWeight(1)
        .margin({ top: 20 })
      }
    }
    .width('100%')
    .height('100%')
    .padding({ left: 20, right: 20, top: 56, bottom: 24 })
    .backgroundColor('#0B1020')
  }
}
