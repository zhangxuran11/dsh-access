import { router } from '@kit.ArkUI';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { HostNavParams } from '../common/NavParams';
import { HostInfo, HubApi, HubApiError } from '../services/HubApi';

/**
 * 主机列表页：GET /api/hosts，列出 hostId 与 name。
 * 点一台主机 -> 会话列表页（pages/Sessions）。
 * 空态显示「没有在线主机」；401 时清会话并回登录页。
 */
@Entry
@Component
struct Hosts {
  @State hosts: HostInfo[] = [];
  @State loading: boolean = true;
  @State errorText: string = '';

  aboutToAppear(): void {
    this.refresh();
  }

  private refresh(): void {
    this.loading = true;
    this.errorText = '';
    HubApi.listHosts()
      .then((hosts: HostInfo[]) => {
        this.hosts = hosts;
      })
      .catch((error: HubApiError) => {
        this.errorText = error.message;
      })
      .finally(() => {
        this.loading = false;
      });
  }

  private logout(): void {
    Session.clear();
    router.replaceUrl({ url: 'pages/Index' });
  }

  /** 进入这台主机的会话列表。 */
  private openSessions(host: HostInfo): void {
    const params: HostNavParams = new HostNavParams();
    params.hostId = host.hostId;
    params.hostName = host.name;
    router.pushUrl({ url: 'pages/Sessions', params: params });
  }

  build() {
    Column() {
      Row() {
        Column() {
          Text('在线主机')
            .fontSize(24)
            .fontWeight(FontWeight.Bold)
            .fontColor('#E8ECF7')
          Text('共 ' + this.hosts.length + ' 台')
            .fontSize(13)
            .fontColor('#94A0BD')
            .margin({ top: 2 })
          Text(AppConfig.getHubBaseUrl())
            .fontSize(11)
            .fontColor('#5B6B93')
            .margin({ top: 2 })
        }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)

        Button('刷新')
          .fontSize(14)
          .height(36)
          .margin({ right: 8 })
          .onClick(() => {
            this.refresh();
          })
        Button('退出')
          .fontSize(14)
          .height(36)
          .backgroundColor('#141B31')
          .fontColor('#E8ECF7')
          .onClick(() => {
            this.logout();
          })
      }
      .width('100%')
      .alignItems(VerticalAlign.Top)

      if (this.loading) {
        Column() {
          LoadingProgress()
            .width(48)
            .height(48)
            .color('#7C9CFF')
          Text('加载中…')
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
          Text('hub 地址：' + AppConfig.getHubBaseUrl())
            .fontSize(12)
            .fontColor('#5B6B93')
            .textAlign(TextAlign.Center)
            .margin({ top: 8 })
          Button('重试')
            .height(40)
            .margin({ top: 16 })
            .onClick(() => {
              this.refresh();
            })
          Button('重新登录')
            .height(40)
            .margin({ top: 8 })
            .backgroundColor('#141B31')
            .fontColor('#E8ECF7')
            .onClick(() => {
              this.logout();
            })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else if (this.hosts.length === 0) {
        Column() {
          Text('没有在线主机')
            .fontSize(16)
            .fontColor('#94A0BD')
          Text('先启动 connector 并连到 hub 的隧道端口')
            .fontSize(12)
            .fontColor('#5B6B93')
            .textAlign(TextAlign.Center)
            .margin({ top: 8 })
        }
        .width('100%')
        .layoutWeight(1)
        .justifyContent(FlexAlign.Center)
      } else {
        List({ space: 10 }) {
          ForEach(this.hosts, (host: HostInfo) => {
            ListItem() {
              Row() {
                Column() {
                  Text(host.name)
                    .fontSize(17)
                    .fontWeight(FontWeight.Medium)
                    .fontColor('#E8ECF7')
                    .width('100%')
                  Text(host.hostId)
                    .fontSize(13)
                    .fontColor('#7C9CFF')
                    .margin({ top: 4 })
                    .width('100%')
                  Text('连接于 ' + host.connectedAt)
                    .fontSize(12)
                    .fontColor('#94A0BD')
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
              .alignItems(VerticalAlign.Center)
              .width('100%')
              .padding(14)
              .borderRadius(12)
              .backgroundColor('#141B31')
              .onClick(() => {
                this.openSessions(host);
              })
            }
          }, (host: HostInfo) => host.hostId)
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
