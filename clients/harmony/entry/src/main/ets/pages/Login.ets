import { router } from '@kit.ArkUI';
import { AppConfig } from '../common/AppConfig';
import { RouteIntent } from '../common/RouteIntent';
import { HubApi, HubApiError } from '../services/HubApi';
import { SavedAccount, SavedCredentials } from '../common/SavedAccount';
import { userAuth } from '@kit.UserAuthenticationKit';

/**
 * 登录页：用户名 + 密码，登录成功后进入主机列表。
 * 左上角“←”回到连接页修改 hub 地址。
 */
@Entry
@Component
struct Login {
  @State username: string = '';
  @State password: string = '';
  @State busy: boolean = false;
  @State errorText: string = '';
  @State hub: string = AppConfig.getHubBaseUrl();
  private restoreStarted: boolean = false;

  onPageShow(): void {
    this.hub = AppConfig.getHubBaseUrl();
    if (!this.restoreStarted) {
      this.restoreStarted = true;
      this.restoreSaved();
    }
  }

  /** 自动填充上次登录的账号密码；有凭据时先做人脸/指纹认证。 */
  private async restoreSaved(): Promise<void> {
    const saved: SavedCredentials | null = await SavedAccount.load();
    if (!saved) {
      return;
    }
    const passed: boolean = await this.authenticate();
    if (!passed) {
      return;
    }
    this.username = saved.username;
    this.password = saved.password;
  }

  private authenticate(): Promise<boolean> {
    return new Promise<boolean>((resolve: (value: boolean) => void) => {
      try {
        const authParam: userAuth.AuthParam = {
          challenge: new Uint8Array([]),
          authType: [userAuth.UserAuthType.FACE, userAuth.UserAuthType.FINGERPRINT],
          authTrustLevel: userAuth.AuthTrustLevel.ATL2,
        };
        const widget: userAuth.WidgetParam = { title: '验证身份以自动填充账号密码' };
        const instance: userAuth.UserAuthInstance = userAuth.getUserAuthInstance(authParam, widget);
        const callback: userAuth.IAuthCallback = {
          onResult: (result: userAuth.UserAuthResult) => {
            resolve(result.result === userAuth.UserAuthResultCode.SUCCESS);
          },
        };
        instance.on('result', callback);
        instance.start();
      } catch (error) {
        console.error('biometric auth failed: ' + JSON.stringify(error));
        resolve(false);
      }
    });
  }

  private back(): void {
    router.back();
  }

  private submit(): void {
    if (this.busy) {
      return;
    }
    const username: string = this.username.trim();
    if (username.length === 0 || this.password.length === 0) {
      this.errorText = '请输入用户名和密码';
      return;
    }
    this.busy = true;
    this.errorText = '';
    HubApi.login(username, this.password)
      .then(() => {
        SavedAccount.save(username, this.password);
        this.password = '';
        if (RouteIntent.hasPending()) {
          RouteIntent.openPending().then((opened: boolean) => {
            if (!opened) {
              router.replaceUrl({ url: 'pages/Hosts' });
            }
          });
          return;
        }
        router.replaceUrl({ url: 'pages/Hosts' });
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
      Row() {
        Text('←')
          .fontSize(22)
          .fontColor('#E8ECF7')
          .padding({ right: 8, top: 2, bottom: 2 })
          .onClick(() => {
            this.back();
          })
        Text('返回')
          .fontSize(14)
          .fontColor('#94A0BD')
          .onClick(() => {
            this.back();
          })
      }
      .width('100%')
      .margin({ bottom: 18 })

      Text('DSH Access')
        .fontSize(30)
        .fontWeight(FontWeight.Bold)
        .fontColor('#E8ECF7')
        .width('100%')
      Text('登录 Hub')
        .fontSize(18)
        .fontColor('#94A0BD')
        .width('100%')
        .margin({ top: 6 })

      Row() {
        Text(this.hub)
          .fontSize(12)
          .fontColor('#5B6B93')
          .layoutWeight(1)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text('更改')
          .fontSize(12)
          .fontColor('#7C9CFF')
          .onClick(() => {
            this.back();
          })
      }
      .width('100%')
      .margin({ top: 4, bottom: 24 })

      TextInput({ placeholder: '用户名', text: this.username })
        .focusable(true)
        .enableAutoFill(false)
        .defaultFocus(true)
        .height(48)
        .width('100%')
        .backgroundColor('#141B31')
        .fontColor('#E8ECF7')
        .placeholderColor('#5B6B93')
        .borderRadius(10)
        .padding({ left: 12, right: 12 })
        .margin({ bottom: 12 })
        .onChange((value: string) => {
          this.username = value;
        })

      TextInput({ placeholder: '密码', text: this.password })
        .focusable(true)
        .enableAutoFill(false)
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

      Text('使用 hub 账号登录')
        .fontSize(11)
        .fontColor('#5B6B93')
        .width('100%')
        .textAlign(TextAlign.Center)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 24, right: 24, top: 72, bottom: 24 })
    .backgroundColor('#0B1020')
  }
}
