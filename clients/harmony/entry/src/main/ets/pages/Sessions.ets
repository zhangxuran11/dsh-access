import { router } from '@kit.ArkUI';
import { Session } from '../common/Session';
import { formatTime, SessionGroup, SessionRow } from '../common/SessionModels';
import { SessionsCache, SessionsCacheEntry } from '../common/SessionsCache';
import { ChatNavParams, HostNavParams } from '../common/NavParams';
import { SessionApi } from '../services/SessionApi';
import { HubApiError } from '../services/HubApi';

/**
 * 会话列表：按工作区分组，过滤子代理 / 空白 / 已归档会话。
 * 列表缓存在 SessionsCache 中，从会话页返回时直接复用，不重新刷新。
 */
@Entry
@Component
struct Sessions {
  @State groups: SessionGroup[] = [];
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

  onPageShow(): void {
    if (this.hostId.length === 0) {
      this.loading = false;
      this.errorText = '缺少 hostId，请返回主机列表重新进入';
      return;
    }
    const cached: SessionsCacheEntry | undefined = SessionsCache.get(this.hostId);
    if (cached !== undefined) {
      this.groups = cached.groups;
      this.loading = false;
      // 缓存超过 45 秒才后台刷新，返回时不闪、不重新加载。
      if (Date.now() - cached.at > 45000) {
        this.refresh(true);
      }
      return;
    }
    this.refresh(false);
  }

  private refresh(background: boolean = false): void {
    if (!background && this.groups.length === 0) {
      this.loading = true;
    }
    this.errorText = '';
    SessionApi.listSessionGroups(this.hostId)
      .then((groups: SessionGroup[]) => {
        this.groups = groups;
        SessionsCache.put(this.hostId, groups);
      })
      .catch((error: HubApiError) => {
        if (error.code === 401) {
          Session.clear();
        }
        // 有缓存时保留旧列表，只在空列表时显示错误。
        if (this.groups.length === 0) {
          this.errorText = error.message;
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

  private totalSessions(): number {
    let total: number = 0;
    for (let i = 0; i < this.groups.length; i++) {
      total += this.groups[i].rows.length;
    }
    return total;
  }

  @Builder
  groupHeader(group: SessionGroup) {
    Row() {
      Text(group.workspaceTitle)
        .fontSize(13)
        .fontWeight(FontWeight.Medium)
        .fontColor('#7C9CFF')
        .maxLines(1)
        .textOverflow({ overflow: TextOverflow.Ellipsis })
        .layoutWeight(1)
      Text(group.rows.length.toString() + ' 个会话')
        .fontSize(11)
        .fontColor('#5B6B93')
    }
    .width('100%')
    .padding({ left: 6, right: 6, top: 10, bottom: 6 })
  }

  build() {
    Column() {
      Row() {
        Text('←')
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
          Text((this.hostName.length > 0 ? this.hostName : this.hostId)
            + (this.totalSessions() > 0 ? ' · ' + this.totalSessions().toString() + ' 个会话' : ''))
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
            this.refresh(false);
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Center)

      if (this.loading && this.groups.length === 0) {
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
      } else if (this.errorText.length > 0 && this.groups.length === 0) {
        Column() {
          Text(this.errorText)
            .fontSize(15)
            .fontColor('#FF8D8D')
            .textAlign(TextAlign.Center)
          Button('重试')
            .height(40)
            .margin({ top: 16 })
            .onClick(() => {
              this.refresh(false);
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
      } else if (this.groups.length === 0) {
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
              this.refresh(false);
            })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else {
        List({ space: 8 }) {
          ForEach(this.groups, (group: SessionGroup) => {
            ListItemGroup({ header: this.groupHeader(group) }) {
              ForEach(group.rows, (row: SessionRow) => {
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

                    Text('→')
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
          }, (group: SessionGroup) => group.workspaceId + '|' + group.workspaceTitle)
        }
        .width('100%')
        .layoutWeight(1)
        .margin({ top: 16 })
      }
    }
    .width('100%')
    .height('100%')
    .padding({ left: 20, right: 20, top: 56, bottom: 24 })
    .backgroundColor('#0B1020')
  }
}
