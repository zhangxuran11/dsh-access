import { router } from '@kit.ArkUI';
import { Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ChatNavParams, HostNavParams } from './NavParams';
import { Session } from './Session';

/**
 * 外部拉起的跳转意图（目前只有「点审批通知」这一条）。
 *
 * 链路：
 *   通知点击 -> WantAgent START_ABILITY 拉起 EntryAbility（want.parameters 带
 *   hostId/hostName/sessionId） -> EntryAbility.onCreate / onNewWant
 *   -> RouteIntent.capture(want) -> RouteIntent.openPending() -> pages/Chat。
 *
 * 冷启动限制：hub_session 目前只存在内存里，进程被杀后点通知只能先到登录页；
 * 这里把 pending 留着，登录成功后再跳（见 pages/Index.ets）。
 */

const LOG_DOMAIN: number = 0x0A17;
const LOG_TAG: string = 'RouteIntent';

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

/** Want.parameters 是 Record<string, Object>，缺失/类型不对都当空串。 */
function readParam(params: Record<string, Object>, key: string): string {
  const value: Object | undefined = params[key];
  if (value === undefined || value === null) {
    return '';
  }
  return value.toString();
}

export class RouteIntent {
  private static pending: ChatNavParams | null = null;

  /**
   * 从 Want 里读出审批通知带的参数。
   * @returns 是否捕获到可用的跳转目标
   */
  static capture(want: Want): boolean {
    const params: Record<string, Object> | undefined = want.parameters;
    if (params === undefined || params === null) {
      return false;
    }
    const hostId: string = readParam(params, 'hostId');
    const sessionId: string = readParam(params, 'sessionId');
    // hostId 是 Chat/Sessions 的必要参数；没有它只能单纯拉起 App，不算有效跳转。
    if (hostId.length === 0) {
      return false;
    }
    const target: ChatNavParams = new ChatNavParams();
    target.hostId = hostId;
    target.hostName = readParam(params, 'hostName');
    target.sessionId = sessionId;
    target.title = readParam(params, 'title');
    RouteIntent.pending = target;
    logInfo('captured route: host=' + hostId + ', session=' + sessionId);
    return true;
  }

  static hasPending(): boolean {
    return RouteIntent.pending !== null;
  }

  /**
   * 跳到 pending 的会话页；审批没带 sessionId 时退一步打开该主机的会话列表。
   * @returns true = 已跳转；false = 失败（pending 保留，等下一次登录/点击）
   */
  static async openPending(): Promise<boolean> {
    const target: ChatNavParams | null = RouteIntent.pending;
    if (target === null) {
      return false;
    }
    if (!Session.isLoggedIn()) {
      // 进程被杀后 hub_session 只在内存里，先留在登录页；登录成功后再跳。
      logInfo('route pending: not logged in yet');
      return false;
    }
    RouteIntent.pending = null;
    try {
      if (target.sessionId.length === 0) {
        const hostParams: HostNavParams = new HostNavParams();
        hostParams.hostId = target.hostId;
        hostParams.hostName = target.hostName;
        await router.pushUrl({ url: 'pages/Sessions', params: hostParams });
        logInfo('route opened: pages/Sessions (approval without sessionId)');
        return true;
      }
      await router.pushUrl({ url: 'pages/Chat', params: target });
      logInfo('route opened: pages/Chat');
      return true;
    } catch (error) {
      RouteIntent.pending = target;
      logError('router.pushUrl failed: ' + (error as BusinessError).message);
      return false;
    }
  }
}
