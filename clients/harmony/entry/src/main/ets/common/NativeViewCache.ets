import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { BuilderNode, FrameNode, NodeController, UIContext } from '@kit.ArkUI';
import { Session } from './Session';

const LOG_DOMAIN: number = 0x0A13;
const LOG_TAG: string = 'NativeViewCache';
const MAX_SLOTS: number = 1;
const LOAD_TIMEOUT_MS: number = 20000;

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function trimSlash(input: string): string {
  let value: string = input.trim();
  while (value.endsWith('/')) {
    value = value.substring(0, value.length - 1);
  }
  return value;
}

/** 一个被缓存的原生视图 Web。离开页面时只解绑，不销毁。 */
export class NativeSlot {
  key: string = '';
  targetUrl: string = '';
  prefix: string = '';
  hostName: string = '';
  cookie: string = '';
  controller: webview.WebviewController = new webview.WebviewController();
  builder: BuilderNode<[NativeSlot]> | null = null;
  loading: boolean = true;
  showError: boolean = false;
  errorText: string = '';
  errorDetail: string = '';
  injected: boolean = false;
  started: boolean = false;
  lastAccess: number = 0;
  watchdog: number = -1;
  listener: (() => void) | null = null;

  notify(): void {
    if (this.listener) {
      this.listener();
    }
  }

  fail(title: string, detail: string): void {
    this.clearWatchdog();
    this.loading = false;
    this.showError = true;
    this.errorText = title;
    this.errorDetail = detail;
    logError('load failed: ' + title + ' | ' + detail);
    this.notify();
  }

  clearWatchdog(): void {
    if (this.watchdog !== -1) {
      clearTimeout(this.watchdog);
      this.watchdog = -1;
    }
  }

  armWatchdog(): void {
    this.clearWatchdog();
    this.watchdog = setTimeout(() => {
      this.watchdog = -1;
      if (this.loading && !this.showError) {
        this.fail('加载超时（20s）', '原生视图在 20 秒内没有完成加载。\n目标：' + this.targetUrl);
      }
    }, LOAD_TIMEOUT_MS);
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.loading = true;
    this.showError = false;
    this.errorText = '';
    this.errorDetail = '';
    this.armWatchdog();
    this.injectCookie();
    try {
      this.controller.loadUrl(this.targetUrl);
      logInfo('loadUrl ' + this.targetUrl);
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      this.fail('无法加载原生视图', businessError.code + ' ' + businessError.message);
    }
  }

  injectCookie(): void {
    const cookie: string = Session.getCookie();
    this.cookie = cookie;
    if (cookie.length === 0) {
      logError('no hub_session cookie');
      return;
    }
    try {
      webview.WebCookieManager.configCookieSync(this.targetUrl, cookie + '; Path=/; SameSite=Lax', false, true);
      this.injected = true;
      logInfo('cookie injected for ' + this.targetUrl);
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      logError('configCookieSync failed: ' + businessError.code + ' ' + businessError.message);
    }
  }

  /** 复用缓存页面时，主动触发页面自身的在线事件/重连按钮；仍异常则兜底刷新。 */
  reconnect(): void {
    if (!this.builder) {
      return;
    }
    const js: string = `(() => {
      try {
        window.dispatchEvent(new Event('online'));
        const wanted = ['连接异常，刷新重试', '连接异常，点击立即重连', '连接中断，正在重试，点击立即重连'];
        const nodes = Array.from(document.querySelectorAll('button, [role="button"]'));
        for (const node of nodes) {
          const text = (node.textContent || '').replace(/\\s/g, '');
          for (const word of wanted) {
            if (text.includes(word.replace(/\\s/g, ''))) {
              node.click();
              return 'clicked';
            }
          }
        }
      } catch (error) {
        return 'error';
      }
      setTimeout(() => {
        try {
          if (document.body && (document.body.innerText || '').indexOf('连接异常') >= 0) {
            location.reload();
          }
        } catch (error) {
        }
      }, 2500);
      return 'none';
    })()`;
    try {
      this.controller.runJavaScript(js).then((result: string) => {
        logInfo('reconnect attempt: ' + result);
      }).catch((error: BusinessError) => {
        logError('reconnect failed: ' + error.message);
      });
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      logError('reconnect exception: ' + businessError.message);
    }
  }

  retry(): void {
    this.started = false;
    this.loading = true;
    this.showError = false;
    this.errorText = '';
    this.errorDetail = '';
    this.injectCookie();
    try {
      this.controller.loadUrl(this.targetUrl);
    } catch (error) {
      const businessError: BusinessError = error as BusinessError;
      this.fail('重试失败', businessError.code + ' ' + businessError.message);
    }
    this.started = true;
    this.armWatchdog();
    this.notify();
  }

  onPageEnd(url: string): void {
    if (!this.started) {
      return;
    }
    this.clearWatchdog();
    this.loading = false;
    if (this.showError) {
      return;
    }
    if (this.prefix.length > 0 && url.indexOf(this.prefix) !== 0 && url.indexOf('/login') >= 0) {
      this.fail('网页被重定向到 hub 登录页', '登录态无效或未带上 cookie。\n最终地址：' + url);
      return;
    }
    logInfo('page end ' + url);
    this.notify();
  }

  onError(request: WebResourceRequest, error: WebResourceError): void {
    if (!this.started || this.showError || !request.isMainFrame()) {
      return;
    }
    this.fail('原生视图加载失败（' + error.getErrorCode().toString() + '）',
      error.getErrorInfo() + '\nURL：' + request.getRequestUrl());
  }

  onHttpError(request: WebResourceRequest, response: WebResourceResponse): void {
    if (!this.started || this.showError || !request.isMainFrame()) {
      return;
    }
    const status: number = response.getResponseCode();
    if (status === 401) {
      this.fail('网页没有带上登录态（HTTP 401）', 'cookie 未生效或已过期。\n目标：' + this.targetUrl);
    } else if (status === 502) {
      this.fail('主机不在线（HTTP 502）', 'hub 连不上这台 Host。\n目标：' + this.targetUrl);
    } else if (status >= 400) {
      this.fail('原生视图返回 HTTP ' + status.toString(), '目标：' + this.targetUrl);
    }
  }

  dispose(): void {
    this.clearWatchdog();
    this.listener = null;
    if (this.builder) {
      try {
        this.builder.dispose();
      } catch (error) {
        logError('builder dispose failed: ' + JSON.stringify(error));
      }
      this.builder = null;
    }
  }
}

@Builder
function nativeWebBuilder(slot: NativeSlot) {
  Web({ src: '', controller: slot.controller })
    .width('100%')
    .height('100%')
    .javaScriptAccess(true)
    .domStorageAccess(true)
    .backgroundColor('#0B1020')
    .onControllerAttached(() => {
      slot.start();
    })
    .onPageBegin((event: OnPageBeginEvent) => {
      logInfo('page begin ' + event.url);
    })
    .onPageEnd((event: OnPageEndEvent) => {
      slot.onPageEnd(event.url);
    })
    .onConsole((event: OnConsoleEvent): boolean => {
      try {
        hilog.info(LOG_DOMAIN, 'NativeViewWeb', '%{public}s', event.message.getMessage());
      } catch (error) {
        logError('console log failed');
      }
      return false;
    })
    .onErrorReceive((event: OnErrorReceiveEvent) => {
      slot.onError(event.request, event.error);
    })
    .onHttpErrorReceive((event: OnHttpErrorReceiveEvent) => {
      slot.onHttpError(event.request, event.response);
    })
}

/** 把缓存槽的 FrameNode 挂到 NodeContainer 上。 */
export class SlotNodeController extends NodeController {
  slot: NativeSlot | null = null;

  makeNode(uiContext: UIContext): FrameNode | null {
    if (!this.slot || !this.slot.builder) {
      return null;
    }
    return this.slot.builder.getFrameNode();
  }
}

/** 原生视图 Web 缓存：按 hostId 复用，LRU 淘汰。 */
export class NativeViewCache {
  private static slots: Map<string, NativeSlot> = new Map();

  static acquire(key: string, hostId: string, hostName: string, hubBase: string, uiContext: UIContext): NativeSlot {
    let slot: NativeSlot | undefined = NativeViewCache.slots.get(key);
    if (!slot) {
      slot = new NativeSlot();
      slot.key = key;
      slot.hostName = hostName;
      slot.prefix = trimSlash(hubBase) + '/h/' + encodeURIComponent(hostId);
      slot.targetUrl = slot.prefix + '/';
      slot.lastAccess = Date.now();
      slot.builder = new BuilderNode<[NativeSlot]>(uiContext);
      slot.builder.build(wrapBuilder(nativeWebBuilder), slot);
      NativeViewCache.slots.set(key, slot);
      logInfo('created slot ' + key + ' -> ' + slot.targetUrl);
    } else {
      slot.lastAccess = Date.now();
      logInfo('reuse slot ' + key);
      return slot;
    }
    // 只保留一个活动 Web：旧视图的 WebSocket 先销毁，避免多个 DSH 客户端互相顶掉。
    NativeViewCache.disposeOthers(key);
    NativeViewCache.evictIfNeeded();
    return slot;
  }

  static touch(key: string): void {
    const slot: NativeSlot | undefined = NativeViewCache.slots.get(key);
    if (slot) {
      slot.lastAccess = Date.now();
    }
  }

  static size(): number {
    return NativeViewCache.slots.size;
  }

  private static disposeOthers(keepKey: string): void {
    const keys: string[] = [];
    NativeViewCache.slots.forEach((slot: NativeSlot, key: string) => {
      if (key !== keepKey) {
        keys.push(key);
      }
    });
    for (let i = 0; i < keys.length; i++) {
      const slot: NativeSlot | undefined = NativeViewCache.slots.get(keys[i]);
      if (slot) {
        slot.dispose();
        NativeViewCache.slots.delete(keys[i]);
        logInfo('disposed slot ' + keys[i]);
      }
    }
  }

  private static evictIfNeeded(): void {
    while (NativeViewCache.slots.size > MAX_SLOTS) {
      NativeViewCache.evictOldest();
    }
  }

  private static evictOldest(): void {
    let oldestKey: string = '';
    let oldestTime: number = Number.MAX_VALUE;
    NativeViewCache.slots.forEach((slot: NativeSlot, key: string) => {
      if (slot.lastAccess < oldestTime) {
        oldestTime = slot.lastAccess;
        oldestKey = key;
      }
    });
    if (oldestKey.length > 0) {
      const slot: NativeSlot | undefined = NativeViewCache.slots.get(oldestKey);
      if (slot) {
        slot.dispose();
        NativeViewCache.slots.delete(oldestKey);
        logInfo('evicted slot ' + oldestKey);
      }
    }
  }

  /** 内存紧张时主动收缩：0 正常，1 中等，2 低，3 严重。 */
  static onMemoryLevel(level: number): void {
    const keep: number = level >= 3 ? 0 : level === 2 ? 1 : level === 1 ? 2 : MAX_SLOTS;
    while (NativeViewCache.slots.size > keep) {
      NativeViewCache.evictOldest();
    }
    logInfo('memory level ' + level + ', keep ' + keep + ', size ' + NativeViewCache.slots.size);
  }
}
