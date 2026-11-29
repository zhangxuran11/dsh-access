import { router } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { PluginNavParams } from '../common/NavParams';

const LOG_DOMAIN: number = 0x0A12;
const LOG_TAG: string = 'PluginView';
const SESSION_COOKIE_NAME: string = 'hub_session';
/** 首屏加载兜底：超时还没 onPageEnd 就显示错误页，避免一直转圈。 */
const LOAD_TIMEOUT_MS: number = 20000;

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

/**
 * 拼 hub 的 /h/<hostId> 前缀：去掉 base 末尾的 '/' 再拼，避免出现双斜杠。
 * 注意：这个前缀既用于 Web 的 URL，也用于 configCookieSync 的 url 参数，
 * 两者的 host（含端口）必须完全一致，cookie 才会被网页请求带上。
 */
function buildHostPrefix(base: string, hostId: string): string {
  let trimmed: string = base.trim();
  while (trimmed.endsWith('/')) {
    trimmed = trimmed.substring(0, trimmed.length - 1);
  }
  return trimmed + '/h/' + encodeURIComponent(hostId);
}

/**
 * 插件视图：用 ArkWeb 内嵌 hub 的 /h/<hostId>/ 反向代理页面。
 *
 * 只做“整页可用”验证：
 * - 加载前把 Session 里的 hub_session 注入 WebView 的 cookie（Path=/，host-only）；
 * - 不注入 JS 去改网页 DOM，网页侧边栏/输入框保持原样；
 * - 加载失败、HTTP 401/502、被重定向到 /login 都显示错误页 + 重试，不留白屏。
 */
@Entry
@Component
struct PluginView {
  /** 网页加载中（盖一层 loading，避免 Web 组件初始化时的白屏）。 */
  @State loading: boolean = true;
  /** 是否显示错误页（错误页覆盖在 Web 之上，Web 仍保留，重试不用重建组件）。 */
  @State showError: boolean = false;
  @State errorText: string = '';
  @State errorDetail: string = '';
  private hostId: string = '';
  private hostName: string = '';
  /** 例：http://10.168.1.147:9787/h/mate70（结尾不带 '/'）。 */
  private pagePrefix: string = '';
  /** 实际加载的地址：pagePrefix + '/'。 */
  private targetUrl: string = '';
  /** @State 之外的对象：WebviewController 不能进状态管理。 */
  private controller: webview.WebviewController = new webview.WebviewController();
  private controllerReady: boolean = false;
  /** 是否已经开始过真实加载（用于忽略 Web 初始 about:blank 的事件）。 */
  private hasStarted: boolean = false;
  /** cookie 注入失败的原因，只用于错误页提示。 */
  private injectError: string = '';
  /** 首屏加载超时定时器；-1 表示没在计时。 */
  private watchdog: number = -1;

  aboutToAppear(): void {
    const raw: Object = router.getParams();
    const params: PluginNavParams = raw ? raw as PluginNavParams : new PluginNavParams();
    this.hostId = params.hostId ? params.hostId : '';
    this.hostName = params.hostName ? params.hostName : '';

    if (this.hostId.length === 0) {
      this.fail('缺少 hostId', '请返回会话页，重新点顶部的「插件视图」。');
      return;
    }

    const base: string = AppConfig.getHubBaseUrl();
    if (base.length === 0) {
      this.fail('hub 地址为空', '请先在 AppConfig 里配置 hub 地址。');
      return;
    }
    if (!base.startsWith('http://') && !base.startsWith('https://')) {
      this.fail('hub 地址不合法', 'hub 地址必须以 http:// 或 https:// 开头：' + base);
      return;
    }

    this.pagePrefix = buildHostPrefix(base, this.hostId);
    this.targetUrl = this.pagePrefix + '/';
    logInfo('plugin target: ' + this.targetUrl);
  }

  aboutToDisappear(): void {
    this.clearWatchdog();
  }

  // ------------------------------------------------------------ loading

  private armWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      this.watchdog = -1;
      if (this.loading && !this.showError) {
        this.fail('加载超时（20s）',
          'Web 组件在 20 秒内没有完成首屏加载。请检查手机与 hub 是否同一网络、'
            + 'hub 的 /h/ 代理是否可达，然后点「重试」。\n目标：' + this.targetUrl + this.injectHint());
      }
    }, LOAD_TIMEOUT_MS);
  }

  private clearWatchdog(): void {
    if (this.watchdog !== -1) {
      clearTimeout(this.watchdog);
      this.watchdog = -1;
    }
  }

  /** onControllerAttached 之后才能调用 WebviewController 的接口。 */
  private startLoad(): void {
    if (this.controllerReady) {
      return;
    }
    this.controllerReady = true;
    if (this.targetUrl.length === 0) {
      return;
    }
    this.hasStarted = true;
    this.loading = true;
    this.showError = false;
    this.errorText = '';
    this.errorDetail = '';
    this.injectError = '';
    this.armWatchdog();
    this.injectSessionCookie();
    this.loadTarget();
  }

  private loadTarget(): void {
    try {
      this.controller.loadUrl(this.targetUrl);
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      this.fail('无法加载插件页', 'loadUrl 调用失败：' + businessError.code + ' ' + businessError.message);
    }
  }

  /**
   * 把原生登录拿到的 hub_session 同步到 WebView。
   *
   * url 传的是 "http://<hub>/h/<hostId>/"：
   * - cookie 的 host 由 url 的 host 决定（cookie 本身不区分端口），必须是 hub 的地址，
   *   不能传 Host 的内网地址，也不能传 dsh web 的其它域名；
   * - value 里显式带 Path=/，覆盖 WebView 默认按 url 路径推导的 path，
   *   这样 /h/<hostId>/ 下的页面、XHR 和 WebSocket 握手都会带上；
   * - 不加 Domain 属性，得到 host-only cookie，只对 hub 这一个 host 生效；
   * - includeHttpOnly=true 允许覆盖网页自己种下的同名 HttpOnly cookie。
   */
  private injectSessionCookie(): void {
    const cookie: string = Session.getCookie();
    if (cookie.length === 0) {
      this.injectError = '本地没有 hub_session（未登录或登录态已过期）';
      logError('inject skipped: ' + this.injectError);
      return;
    }
    try {
      const value: string = cookie + '; Path=/; SameSite=Lax';
      webview.WebCookieManager.configCookieSync(this.targetUrl, value, false, true);
      logInfo('configCookieSync ok: url=' + this.targetUrl + ', path=/, value=' + cookie.length + ' chars');

      // 回读验证：读不到时只记日志/错误提示，仍然尝试加载（由 401 分支兜底）。
      const stored: string = webview.WebCookieManager.fetchCookieSync(this.targetUrl);
      if (stored.indexOf(SESSION_COOKIE_NAME + '=') < 0) {
        this.injectError = '注入后按 ' + this.targetUrl + ' 回读不到 hub_session（检查 url 的 host 与 hub 是否一致）';
        logError(this.injectError);
      }
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      this.injectError = 'configCookieSync 失败：' + businessError.code + ' ' + businessError.message;
      logError(this.injectError);
    }
  }

  private retry(): void {
    if (this.targetUrl.length === 0) {
      return;
    }
    this.loading = true;
    this.showError = false;
    this.errorText = '';
    this.errorDetail = '';
    this.injectError = '';
    this.armWatchdog();
    this.injectSessionCookie();
    if (this.controllerReady) {
      this.loadTarget();
    }
  }

  private fail(title: string, detail: string): void {
    this.clearWatchdog();
    this.loading = false;
    this.showError = true;
    this.errorText = title;
    this.errorDetail = detail;
    logError('load failed: ' + title + ' | ' + detail);
  }

  // ------------------------------------------------------------ Web 事件

  private handlePageBegin(url: string): void {
    if (!this.hasStarted || !this.isRealPage(url)) {
      return;
    }
    this.loading = true;
  }

  private handlePageEnd(url: string): void {
    if (!this.hasStarted || !this.isRealPage(url)) {
      return;
    }
    this.clearWatchdog();
    this.loading = false;
    if (this.showError) {
      // 401/502 的错误页已经先一步显示，不要被 onPageEnd 覆盖。
      return;
    }
    if (this.pagePrefix.length > 0 && url.indexOf(this.pagePrefix) !== 0) {
      if (url.indexOf('/login') >= 0) {
        this.fail('网页被重定向到 hub 登录页',
          '说明网页请求里的 hub_session 无效或没带上（cookie 的 host/path 不匹配，或登录已过期）。'
            + '\n最终地址：' + url + this.injectHint());
        return;
      }
    }
    logInfo('page end: ' + url);
  }

  private handlePageError(request: WebResourceRequest, error: WebResourceError): void {
    if (!this.hasStarted || this.showError || !request.isMainFrame()) {
      return;
    }
    const code: number = error.getErrorCode();
    const info: string = error.getErrorInfo();
    let hint: string = '';
    if (code === -29) {
      hint = '\n错误 -29（ERR_CLEARTEXT_NOT_PERMITTED）：ArkWeb 默认禁止明文 HTTP，'
        + '需要 network_config.json 的 component-config.ArkWeb = true。';
    } else if (code === -10) {
      hint = '\n错误 -10（ERR_ACCESS_DENIED）：网络/权限被拒绝；如果 hub 是 http://，'
        + '先确认 network_config.json 的 component-config.ArkWeb = true 并重装应用。';
    }
    this.fail('插件页面加载失败（' + code.toString() + '）',
      info + hint + '\nURL：' + request.getRequestUrl() + this.injectHint());
  }

  private handleHttpError(request: WebResourceRequest, response: WebResourceResponse): void {
    if (!this.hasStarted || this.showError || !request.isMainFrame()) {
      return;
    }
    const status: number = response.getResponseCode();
    if (status === 401) {
      this.fail('网页没有带上登录态（HTTP 401）',
        'hub 的 /h/ 代理要求 hub_session cookie。'
          + '\n' + (this.injectError.length > 0 ? '注入结果：' + this.injectError
            : 'cookie 已注入，但网页请求仍未带上。')
          + '\n目标：' + this.targetUrl
          + '\n点「重试」会重新注入 cookie 后再加载。');
      return;
    }
    if (status === 502) {
      this.fail('主机不在线（HTTP 502）',
        'hub 连不上这台 Host。确认 Host 上的 dsh 已启动并连上 hub 后，再点「重试」。'
          + '\n目标：' + this.targetUrl);
      return;
    }
    if (status >= 400) {
      this.fail('插件页面返回 HTTP ' + status.toString(),
        '目标：' + this.targetUrl + '\n可以点「重试」，或返回会话页检查主机状态。');
    }
  }

  /** 只把 Web 的 console error 和 WebSocket 相关日志转进 hilog，便于真机定位。 */
  private handleConsole(message: ConsoleMessage): void {
    const text: string = message.getMessage();
    const lower: string = text.toLowerCase();
    if (message.getMessageLevel() === MessageLevel.Error
      || lower.indexOf('websocket') >= 0
      || lower.indexOf('ws://') >= 0
      || lower.indexOf('wss://') >= 0) {
      logInfo('[web console] ' + text);
    }
  }

  private injectHint(): string {
    if (this.injectError.length === 0) {
      return '';
    }
    return '\ncookie：' + this.injectError;
  }

  /** 忽略 Web 组件初始的空 src / about:blank，只处理真实页面导航。 */
  private isRealPage(url: string): boolean {
    return url.length > 0 && !url.startsWith('about:') && !url.startsWith('data:');
  }

  private subtitle(): string {
    const name: string = this.hostName.length > 0 ? this.hostName : this.hostId;
    return name + ' · 内嵌 dsh web';
  }

  build() {
    Column() {
      // 顶部返回条：返回上一页；右侧刷新 = 重新注入 cookie + 重新加载。
      Row() {
        Text('‹')
          .fontSize(30)
          .fontColor('#E8ECF7')
          .width(32)
          .onClick(() => {
            router.back();
          })
        Column() {
          Text('插件视图')
            .fontSize(18)
            .fontWeight(FontWeight.Medium)
            .fontColor('#E8ECF7')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          Text(this.subtitle())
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

      // 网页区域：Web 始终存在，错误页/loading 作为覆盖层。
      Stack({ alignContent: Alignment.Center }) {
        Web({ src: '', controller: this.controller })
          .width('100%')
          .height('100%')
          .javaScriptAccess(true)
          .domStorageAccess(true)
          .backgroundColor('#0B1020')
          .onControllerAttached(() => {
            this.startLoad();
          })
          .onPageBegin((event: OnPageBeginEvent) => {
            this.handlePageBegin(event.url);
          })
          .onPageEnd((event: OnPageEndEvent) => {
            this.handlePageEnd(event.url);
          })
          .onErrorReceive((event: OnErrorReceiveEvent) => {
            this.handlePageError(event.request, event.error);
          })
          .onHttpErrorReceive((event: OnHttpErrorReceiveEvent) => {
            this.handleHttpError(event.request, event.response);
          })
          .onConsole((event: OnConsoleEvent): boolean => {
            this.handleConsole(event.message);
            // 返回 false：不拦截 console，网页仍按默认行为输出。
            return false;
          })

        if (this.loading && !this.showError) {
          Column() {
            LoadingProgress()
              .width(48)
              .height(48)
              .color('#7C9CFF')
            Text('正在加载插件页…')
              .fontSize(14)
              .fontColor('#94A0BD')
              .margin({ top: 12 })
            Text(this.targetUrl)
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
            if (this.targetUrl.length > 0) {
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
                router.back();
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
