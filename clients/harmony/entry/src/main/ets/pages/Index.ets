import { router } from '@kit.ArkUI';
import { common } from '@kit.AbilityKit';
import { AppConfig } from '../common/AppConfig';
import { HubStore } from '../common/HubStore';

function normalizeHub(input: string): string {
  const value: string = input.trim();
  if (!/^https?:\/\//i.test(value)) {
    return '';
  }
  return value.endsWith('/') ? value.substring(0, value.length - 1) : value;
}

/**
 * 连接页：先确认 hub 地址，再进入登录页（与 pc-electron 逻辑一致）。
 */
@Entry
@Component
struct Index {
  @State hub: string = AppConfig.DEFAULT_HUB_BASE_URL;
  @State busy: boolean = false;
  @State errorText: string = '';

  aboutToAppear(): void {
    const context = getContext(this) as common.UIAbilityContext;
    HubStore.load(context).then((value: string) => {
      this.hub = value;
    });
  }

  private connect(): void {
    if (this.busy) {
      return;
    }
    const normalized: string = normalizeHub(this.hub);
    if (normalized.length === 0) {
      this.errorText = '地址格式不正确，需要 http:// 或 https://';
      return;
    }
    this.busy = true;
    this.errorText = '';
    const context = getContext(this) as common.UIAbilityContext;
    HubStore.save(context, normalized)
      .then(() => {
        this.busy = false;
        router.pushUrl({ url: 'pages/Login' });
      })
      .catch(() => {
        this.busy = false;
        this.errorText = '保存失败，请重试';
      });
  }

  build() {
    Column() {
      Text('DSH ACCESS')
        .fontSize(12)
        .fontColor('#7C9CFF')
        .letterSpacing(2)
        .width('100%')
      Text('连接 Hub')
        .fontSize(30)
        .fontWeight(FontWeight.Bold)
        .fontColor('#E8ECF7')
        .width('100%')
        .margin({ top: 6 })
      Text('确认服务器地址后点“连接”，进入登录界面。')
        .fontSize(14)
        .fontColor('#94A0BD')
        .width('100%')
        .margin({ top: 6, bottom: 24 })

      Text('Hub 地址')
        .fontSize(13)
        .fontColor('#C7CFE4')
        .width('100%')
        .margin({ bottom: 6 })
      TextInput({ placeholder: 'http://127.0.0.1:8080', text: this.hub })
        .height(48)
        .width('100%')
        .backgroundColor('#141B31')
        .fontColor('#E8ECF7')
        .placeholderColor('#5B6B93')
        .borderRadius(10)
        .padding({ left: 12, right: 12 })
        .onChange((value: string) => {
          this.hub = value;
        })
        .onSubmit(() => {
          this.connect();
        })

      if (this.errorText.length > 0) {
        Text(this.errorText)
          .fontSize(13)
          .fontColor('#FF8D8D')
          .width('100%')
          .margin({ top: 10 })
      }

      Button(this.busy ? '连接中…' : '连接')
        .width('100%')
        .height(46)
        .fontSize(17)
        .margin({ top: 18 })
        .enabled(!this.busy)
        .onClick(() => {
          this.connect();
        })

      Blank()

      Text('之后可在登录页按左上角“←”回到这里修改地址')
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
