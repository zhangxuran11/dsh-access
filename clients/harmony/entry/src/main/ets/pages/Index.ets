import { router } from '@kit.ArkUI';
import { AppConfig } from '../common/AppConfig';
import { RouteIntent } from '../common/RouteIntent';
import { HubApi, HubApiError } from '../services/HubApi';

/** 开发版：登录页预填默认密码，并在首次进入页面时自动提交一次登录。 */
const AUTO_LOGIN: boolean = true;
const DEFAULT_PASSWORD: string = 'Ig83mw1POTocHLFej0Dv';
const DEFAULT_USERNAME: string = 'ubuntu';

/**
 * 自动登录只在本次进程内尝试一次：
 * 避免登录失败后循环重试，也避免从主机列表「退出」回到登录页时又被自动登回去。
 */
let autoLoginAttempted: boolean = false;

/**
 * 登录页：密码输入 + 登录按钮。
 * 登录成功后跳转到主机列表页（pages/Hosts）。
 */
@Entry
@Component
struct Index {
  @State password: string = DEFAULT_PASSWORD;
  @State busy: boolean = false;
  @State errorText: string = '';

  onPageShow(): void {
    if (!AUTO_LOGIN || autoLoginAttempted) {
      return;
    }
    autoLoginAttempted = true;
    this.submit();
  }

  private submit(): void {
    if (this.busy) {
      return;
    }
    if (this.password.length === 0) {
      this.errorText = '请输入访问密码';
      return;
    }
    this.busy = true;
    this.errorText = '';
    HubApi.login(DEFAULT_USERNAME, this.password)
      .then(() => {
        this.password = '';
        // 冷启动点审批通知：登录成功后补跳到对应会话；跳不了再回主机列表。
        if (RouteIntent.hasPending()) {
          RouteIntent.openPending().then((opened: boolean) => {
            if (!opened) {
              router.pushUrl({ url: 'pages/Hosts' });
            }
          });
          return;
        }
        router.pushUrl({ url: 'pages/Hosts' });
      })
      .catch((error: HubApiError) => {
        this.errorText = error.message;
      })
      .finally(() => {
        this.busy = false;
      });
  }

  build() {
    Column() {
      Text('DSH Access')
        .fontSize(32)
        .fontWeight(FontWeight.Bold)
        .fontColor('#E8ECF7')
        .width('100%')
      Text('登录 Hub')
        .fontSize(18)
        .fontColor('#94A0BD')
        .width('100%')
        .margin({ top: 6 })
      Text(AppConfig.getHubBaseUrl())
        .fontSize(12)
        .fontColor('#5B6B93')
        .width('100%')
        .margin({ top: 4, bottom: 28 })

      TextInput({ placeholder: '访问密码', text: this.password })
        .type(InputType.Password)
        .height(48)
        .width('100%')
        .backgroundColor('#141B31')
        .fontColor('#E8ECF7')
        .placeholderColor('#5B6B93')
        .borderRadius(10)
        .padding({ left: 12, right: 12 })
        .onChange((value: string) => {
          this.password = value;
        })
        .onSubmit(() => {
          this.submit();
        })

      if (this.errorText.length > 0) {
        Text(this.errorText)
          .fontSize(14)
          .fontColor('#FF8D8D')
          .width('100%')
          .margin({ top: 12 })
      }

      Button(this.busy ? '登录中…' : '登录')
        .width('100%')
        .height(46)
        .fontSize(17)
        .margin({ top: 20 })
        .enabled(!this.busy)
        .onClick(() => {
          this.submit();
        })

      Blank()

      Text(AUTO_LOGIN ? '开发版自动登录，密码默认 dsh-dev' : '密码默认 dsh-dev（hub 侧 DEFAULT_PASSWORD）')
        .fontSize(11)
        .fontColor('#5B6B93')
        .width('100%')
        .textAlign(TextAlign.Center)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 24, right: 24, top: 120, bottom: 24 })
    .backgroundColor('#0B1020')
  }
}
