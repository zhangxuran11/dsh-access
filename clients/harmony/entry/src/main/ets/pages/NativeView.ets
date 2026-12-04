import { router } from '@kit.ArkUI';
import { AppConfig } from '../common/AppConfig';
import { NativeViewNavParams } from '../common/NavParams';
import { NativeSlot, NativeViewCache, SlotNodeController } from '../common/NativeViewCache';

const LOG_TAG: string = 'NativeView';

/**
 * 原生视图：用 ArkWeb 内嵌 hub 的 /h/<hostId>/ 页面。
 * Web 实例在 NativeViewCache 中按 host 缓存，返回/再次进入时复用，不销毁。
 */
@Entry
@Component
struct NativeView {
  @State loading: boolean = true;
  @State showError: boolean = false;
  @State errorText: string = '';
  @State errorDetail: string = '';
  @State subtitle: string = '';
  @State missingParams: boolean = false;
  private slot: NativeSlot | null = null;
  private nodeController: SlotNodeController = new SlotNodeController();

  aboutToAppear(): void {
    const raw: Object = router.getParams();
    const params: NativeViewNavParams = raw ? raw as NativeViewNavParams : new NativeViewNavParams();
    const hostId: string = params.hostId ? params.hostId : '';
    const hostName: string = params.hostName ? params.hostName : '';
    if (hostId.length === 0) {
      this.missingParams = true;
      this.loading = false;
      this.showError = true;
      this.errorText = '缺少 hostId';
      this.errorDetail = '请返回会话页，重新点顶部的「原生视图」。';
      return;
    }
    this.slot = NativeViewCache.acquire(hostId, hostId, hostName, AppConfig.getHubBaseUrl(), this.getUIContext());
    this.nodeController.slot = this.slot;
    this.slot.listener = () => {
      this.sync();
    };
    this.sync();
  }

  onPageShow(): void {
    if (this.slot) {
      setTimeout(() => {
        if (this.slot) {
          this.slot.reconnect();
        }
      }, 250);
    }
  }

  aboutToDisappear(): void {
    if (this.slot) {
      this.slot.listener = null;
    }
    this.nodeController.slot = null;
  }

  private sync(): void {
    const slot: NativeSlot | null = this.slot;
    if (!slot) {
      return;
    }
    this.loading = slot.loading;
    this.showError = slot.showError;
    this.errorText = slot.errorText;
    this.errorDetail = slot.errorDetail;
    this.subtitle = (slot.hostName.length > 0 ? slot.hostName + ' · ' : '') + slot.targetUrl;
  }

  private back(): void {
    router.back();
  }

  private retry(): void {
    if (this.slot) {
      this.slot.retry();
      this.sync();
    }
  }

  build() {
    Column() {
      Row() {
        Text('←')
          .fontSize(30)
          .fontColor('#E8ECF7')
          .width(32)
          .onClick(() => {
            this.back();
          })
        Column() {
          Text('原生视图')
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor('#E8ECF7')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          Text(this.subtitle)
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
            this.retry();
          })
      }
      .width('100%')
      .padding({ left: 12, right: 12 })
      .alignItems(VerticalAlign.Center)

      Stack({ alignContent: Alignment.Center }) {
        if (!this.missingParams) {
          NodeContainer(this.nodeController)
            .width('100%')
            .height('100%')
        }

        if (this.loading && !this.showError) {
          Column() {
            LoadingProgress()
              .width(48)
              .height(48)
              .color('#7C9CFF')
            Text('正在加载原生视图…')
              .fontSize(14)
              .fontColor('#94A0BD')
              .margin({ top: 12 })
            Text(this.slot ? this.slot.targetUrl : '')
              .fontSize(11)
              .fontColor('#5B6B93')
              .maxLines(2)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .textAlign(TextAlign.Center)
              .margin({ top: 6 })
              .padding({ left: 20, right: 20 })
          }
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Center)
          .backgroundColor('#0B1020')
        }

        if (this.showError) {
          Column() {
            Text(this.errorText)
              .fontSize(17)
              .fontWeight(FontWeight.Medium)
              .fontColor('#FF8D8D')
              .textAlign(TextAlign.Center)
              .maxLines(3)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            Text(this.errorDetail)
              .fontSize(12)
              .fontColor('#94A0BD')
              .lineHeight(18)
              .textAlign(TextAlign.Start)
              .width('100%')
              .margin({ top: 12 })
              .padding(12)
              .borderRadius(10)
              .backgroundColor('#141B31')
              .border({ width: 1, color: '#2A3554' })
            if (this.slot) {
              Button('重试')
                .height(42)
                .width('100%')
                .margin({ top: 16 })
                .backgroundColor('#2B4CFF')
                .fontColor('#F4F7FF')
                .onClick(() => {
                  this.retry();
                })
            }
            Button('返回会话页')
              .height(42)
              .width('100%')
              .margin({ top: 8 })
              .backgroundColor('#141B31')
              .fontColor('#E8ECF7')
              .onClick(() => {
                this.back();
              })
          }
          .width('100%')
          .height('100%')
          .padding({ left: 20, right: 20 })
          .justifyContent(FlexAlign.Center)
          .backgroundColor('#0B1020')
        }
      }
      .width('100%')
      .layoutWeight(1)
      .margin({ top: 10 })
    }
    .width('100%')
    .height('100%')
    .padding({ top: 48 })
    .backgroundColor('#0B1020')
  }
}
