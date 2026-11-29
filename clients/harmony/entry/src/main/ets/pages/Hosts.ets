import { router } from '@kit.ArkUI';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { HostNavParams } from '../common/NavParams';
import { HostInfo, HubApi, HubApiError } from '../services/HubApi';
import { ApprovalHost, ApprovalMonitor } from '../services/ApprovalMonitor';
import { NotificationService } from '../services/NotificationService';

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
  /** 通知总开关（系统设置里可随时改）；只在设置入口提示，不影响主流程。 */
  @State notifyEnabled: boolean = false;
  @State notifyKnown: boolean = false;

  aboutToAppear(): void {
    this.refresh();
    this.refreshNotify();
  }

  onPageShow(): void {
    // 从系统通知设置返回时开关可能变了，重新读一次。
    this.refreshNotify();
  }

  private refresh(): void {
    this.loading = true;
    this.errorText = '';
    HubApi.listHosts()
      .then((hosts: HostInfo[]) => {
        this.hosts = hosts;
        // 应用级审批轮询的数据源：当前所有在线主机。
        const watched: ApprovalHost[] = [];
        for (let i = 0; i < hosts.length; i++) {
          watched.push(new ApprovalHost(hosts[i].hostId, hosts[i].name));
        }
        ApprovalMonitor.setHosts(watched);
      })
      .catch((error: HubApiError) => {
        this.errorText = error.message;
      })
      .finally(() => {
        this.loading = false;
      });
  }

  private refreshNotify(): void {
    NotificationService.isEnabled().then((enabled: boolean) => {
      this.notifyEnabled = enabled;
      this.notifyKnown = true;
    });
  }

  /** 用户主动开启通知：打开系统「应用通知」半模态设置页。 */
  private openNotifySettings(): void {
    NotificationService.openSettings().then((enabled: boolean) => {
      this.notifyEnabled = enabled;
      this.notifyKnown = true;
    });
  }

  private logout(): void {
    ApprovalMonitor.stopAll();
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
          Row() {
            Text(!this.notifyKnown ? '通知：检查中…'
              : (this.notifyEnabled ? '通知：已开启' : '通知：未开启（后台审批提醒不可用）'))
              .fontSize(11)
              .fontColor(this.notifyKnown && !this.notifyEnabled ? '#FFC46B' : '#5B6B93')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.notifyKnown && !this.notifyEnabled) {
              Text('去开启')
                .fontSize(11)
                .fontColor('#7C9CFF')
                .margin({ left: 6 })
                .onClick(() => {
                  this.openNotifySettings();
                })
            }
          }
          .margin({ top: 4 })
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
