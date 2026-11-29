import { hilog } from '@kit.PerformanceAnalysisKit';
import { ApprovalApi, ApprovalItem } from './ApprovalApi';
import { HubApiError } from './HubApi';
import { Session } from '../common/Session';
import { NotificationService } from './NotificationService';

/**
 * 应用级审批轮询（不再只跑在 Chat 页）。
 *
 * - 主机列表页把在线主机注册进来，本类每 3s 拉一遍每台主机的待决审批；
 * - 发现「新的」审批（按 hostId + approvalId 去重）就发本地通知；
 * - App 在前台且正停在某个主机的会话页时，审批卡本身已经在屏幕上，不再发通知；
 * - 审批被决定/超时消失后，清掉去重记录并撤回对应通知。
 *
 * Chat 页通过 addWatcher 订阅最新列表，不再自己发 HTTP 轮询审批。
 */

const LOG_DOMAIN: number = 0x0A15;
const LOG_TAG: string = 'ApprovalMonitor';
/** 应用级轮询间隔；比 Chat 原来的 2s 稍慢，减少后台流量。 */
const POLL_INTERVAL_MS: number = 3000;
/** 一轮最多发几条通知，避免首次进入时一屏 pending 审批刷屏。 */
const MAX_NOTIFY_PER_CYCLE: number = 5;
/** 去重 key 的分隔符：hostId 和 approval id 都可能含普通字符。 */
const KEY_SEP: string = '\u0000';

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function keyOf(hostId: string, approvalId: string): string {
  return hostId + KEY_SEP + approvalId;
}

/** 一台被监听的主机。 */
export class ApprovalHost {
  hostId: string = '';
  hostName: string = '';

  constructor(hostId: string, hostName: string) {
    this.hostId = hostId;
    this.hostName = hostName;
  }
}

/**
 * Chat 页的订阅回调。
 * 用类包一层函数，避免 ArkTS 对「结构类型 / 匿名对象」的限制。
 */
export class ApprovalWatcher {
  readonly onItems: (hostId: string, items: ApprovalItem[]) => void;

  constructor(onItems: (hostId: string, items: ApprovalItem[]) => void) {
    this.onItems = onItems;
  }
}

export class ApprovalMonitor {
  private static hosts: ApprovalHost[] = [];
  private static watchers: ApprovalWatcher[] = [];
  /** 每台主机最近一次成功拉到的审批列表。 */
  private static latest: Map<string, ApprovalItem[]> = new Map<string, ApprovalItem[]>();
  /** 已经处理过的审批：key = hostId + \0 + approvalId，value = 通知 id（-1 = 已看过/被限流，没发通知）。 */
  private static notified: Map<string, number> = new Map<string, number>();
  private static inFlight: Set<string> = new Set<string>();
  private static timer: number = -1;
  private static cycling: boolean = false;
  /** App 是否在前台（EntryAbility.onForeground / onBackground 维护）。 */
  private static foreground: boolean = true;
  /** 当前前台可见的主机（Chat 页 onPageShow 设置，onPageHide 清空）。 */
  private static visibleHostId: string = '';

  /** 主机列表页拉到在线主机后整体替换监听列表。 */
  static setHosts(hosts: ApprovalHost[]): void {
    const nextIds: Set<string> = new Set<string>();
    for (let i = 0; i < hosts.length; i++) {
      if (hosts[i].hostId.length > 0) {
        nextIds.add(hosts[i].hostId);
      }
    }

    // 下线的主机：撤掉它名下还没消失的通知，并清缓存。
    const removed: string[] = [];
    for (let i = 0; i < ApprovalMonitor.hosts.length; i++) {
      const hostId: string = ApprovalMonitor.hosts[i].hostId;
      if (!nextIds.has(hostId)) {
        removed.push(hostId);
      }
    }
    for (let i = 0; i < removed.length; i++) {
      ApprovalMonitor.dropHost(removed[i]);
    }

    ApprovalMonitor.hosts = hosts;
    logInfo('watch hosts: ' + hosts.length.toString());
    ApprovalMonitor.startTimer();
  }

  /** 保证某台主机在被监听（Chat 直接进入、主机列表还没刷新时用）。 */
  static addHost(hostId: string, hostName: string): void {
    if (hostId.length === 0) {
      return;
    }
    for (let i = 0; i < ApprovalMonitor.hosts.length; i++) {
      if (ApprovalMonitor.hosts[i].hostId === hostId) {
        return;
      }
    }
    ApprovalMonitor.hosts.push(new ApprovalHost(hostId, hostName));
    logInfo('add host: ' + hostId);
    ApprovalMonitor.startTimer();
  }

  static latestOf(hostId: string): ApprovalItem[] {
    const items: ApprovalItem[] | undefined = ApprovalMonitor.latest.get(hostId);
    return items !== undefined ? items : [];
  }

  static addWatcher(watcher: ApprovalWatcher): void {
    if (ApprovalMonitor.watchers.indexOf(watcher) < 0) {
      ApprovalMonitor.watchers.push(watcher);
    }
  }

  static removeWatcher(watcher: ApprovalWatcher | null): void {
    if (watcher === null) {
      return;
    }
    const index: number = ApprovalMonitor.watchers.indexOf(watcher);
    if (index >= 0) {
      ApprovalMonitor.watchers.splice(index, 1);
    }
  }

  static setForeground(value: boolean): void {
    if (ApprovalMonitor.foreground === value) {
      return;
    }
    ApprovalMonitor.foreground = value;
    logInfo('foreground=' + value.toString());
    // 回到后台时不再监听「当前可见页」，否则会把前台那一页的抑制状态带到后台。
    if (!value) {
      ApprovalMonitor.visibleHostId = '';
    }
  }

  static setVisibleHost(hostId: string): void {
    ApprovalMonitor.visibleHostId = hostId;
  }

  /** 决定/否决后立刻补一拍，让卡片和通知及时消失。 */
  static refreshNow(hostId: string): void {
    if (hostId.length === 0 || !Session.isLoggedIn()) {
      return;
    }
    for (let i = 0; i < ApprovalMonitor.hosts.length; i++) {
      if (ApprovalMonitor.hosts[i].hostId === hostId) {
        ApprovalMonitor.pollHost(ApprovalMonitor.hosts[i]);
        return;
      }
    }
  }

  /** 退出登录 / Ability 销毁：停轮询、撤通知、清状态。 */
  static stopAll(): void {
    ApprovalMonitor.stopTimer();
    ApprovalMonitor.cycling = false;
    ApprovalMonitor.inFlight.clear();
    ApprovalMonitor.notified.forEach((notificationId: number) => {
      NotificationService.cancel(notificationId);
    });
    ApprovalMonitor.notified.clear();
    ApprovalMonitor.latest.clear();
    ApprovalMonitor.hosts = [];
    ApprovalMonitor.visibleHostId = '';
    logInfo('stopped (no hosts watched)');
  }

  private static startTimer(): void {
    if (ApprovalMonitor.timer !== -1) {
      return;
    }
    ApprovalMonitor.timer = setInterval(() => {
      ApprovalMonitor.pollAll();
    }, POLL_INTERVAL_MS);
    logInfo('poll timer started (' + POLL_INTERVAL_MS.toString() + 'ms)');
    // 注册完主机先立刻拉一拍，不必等 3s。
    ApprovalMonitor.pollAll();
  }

  private static stopTimer(): void {
    if (ApprovalMonitor.timer !== -1) {
      clearInterval(ApprovalMonitor.timer);
      ApprovalMonitor.timer = -1;
    }
  }

  private static pollAll(): void {
    if (!Session.isLoggedIn()) {
      // 未登录（或 cookie 已被 401 清掉）：不轮询，避免无意义的 401 请求。
      ApprovalMonitor.stopTimer();
      return;
    }
    if (ApprovalMonitor.cycling) {
      // 上一轮还没回来（弱网），跳过这一拍，避免请求堆积。
      return;
    }
    const hosts: ApprovalHost[] = ApprovalMonitor.hosts;
    if (hosts.length === 0) {
      return;
    }
    ApprovalMonitor.cycling = true;
    const tasks: Promise<void>[] = [];
    for (let i = 0; i < hosts.length; i++) {
      tasks.push(ApprovalMonitor.pollHost(hosts[i]));
    }
    Promise.all(tasks)
      .catch((error: Object) => {
        logError('poll cycle failed: ' + errorText(error));
      })
      .finally(() => {
        ApprovalMonitor.cycling = false;
      });
  }

  private static async pollHost(host: ApprovalHost): Promise<void> {
    if (host.hostId.length === 0 || ApprovalMonitor.inFlight.has(host.hostId)) {
      return;
    }
    ApprovalMonitor.inFlight.add(host.hostId);
    try {
      const items: ApprovalItem[] = await ApprovalApi.list(host.hostId);
      await ApprovalMonitor.apply(host, items);
    } catch (error) {
      const apiError: HubApiError = error as HubApiError;
      if (apiError !== null && apiError !== undefined && apiError.code === 401) {
        // 登录过期：停掉轮询，由页面提示重新登录；不要在这里反复打 401。
        logError('approval poll 401, stop monitoring');
        ApprovalMonitor.stopAll();
      } else {
        logError('poll ' + host.hostId + ' failed: ' + errorText(error as Object));
      }
    } finally {
      ApprovalMonitor.inFlight.delete(host.hostId);
    }
  }

  private static async apply(host: ApprovalHost, items: ApprovalItem[]): Promise<void> {
    ApprovalMonitor.latest.set(host.hostId, items);

    // 1) 已消失（已决定/超时）的审批：清去重记录 + 撤回通知。
    const alive: Set<string> = new Set<string>();
    for (let i = 0; i < items.length; i++) {
      alive.add(keyOf(host.hostId, items[i].id));
    }
    const stale: string[] = [];
    ApprovalMonitor.notified.forEach((notificationId: number, key: string) => {
      if (key.startsWith(host.hostId + KEY_SEP) && !alive.has(key)) {
        stale.push(key);
      }
    });
    for (let i = 0; i < stale.length; i++) {
      const key: string = stale[i];
      const notificationId: number = ApprovalMonitor.notified.get(key) as number;
      logInfo('approval gone, cancel notification: ' + key.replace(KEY_SEP, '/'));
      await NotificationService.cancel(notificationId);
      ApprovalMonitor.notified.delete(key);
    }

    // 2) 新审批：按需发通知（同一个 approval id 只发一次）。
    let published: number = 0;
    for (let i = 0; i < items.length; i++) {
      const item: ApprovalItem = items[i];
      const key: string = keyOf(host.hostId, item.id);
      if (ApprovalMonitor.notified.has(key)) {
        continue;
      }
      // 前台 + 正停在这台主机的会话页：审批卡就在屏幕上，不再打扰。
      const visible: boolean = ApprovalMonitor.foreground && ApprovalMonitor.visibleHostId === host.hostId;
      if (visible) {
        ApprovalMonitor.notified.set(key, -1);
        logInfo('approval visible on screen, no notification: ' + item.id);
        continue;
      }
      if (published >= MAX_NOTIFY_PER_CYCLE) {
        // 本轮名额用完：记为已处理，避免下一拍继续刷屏；日志留痕。
        ApprovalMonitor.notified.set(key, -1);
        logInfo('notification throttled this cycle: ' + item.id);
        continue;
      }
      const notificationId: number = await NotificationService.publishApproval(item, host.hostId, host.hostName);
      ApprovalMonitor.notified.set(key, notificationId);
      if (notificationId >= 0) {
        published++;
      }
    }

    // 3) 通知 Chat 页刷新审批卡。
    for (let i = 0; i < ApprovalMonitor.watchers.length; i++) {
      ApprovalMonitor.watchers[i].onItems(host.hostId, items);
    }
  }

  private static dropHost(hostId: string): void {
    const stale: string[] = [];
    ApprovalMonitor.notified.forEach((notificationId: number, key: string) => {
      if (key.startsWith(hostId + KEY_SEP)) {
        stale.push(key);
      }
    });
    for (let i = 0; i < stale.length; i++) {
      const key: string = stale[i];
      const notificationId: number = ApprovalMonitor.notified.get(key) as number;
      NotificationService.cancel(notificationId);
      ApprovalMonitor.notified.delete(key);
    }
    ApprovalMonitor.latest.delete(hostId);
    for (let i = 0; i < ApprovalMonitor.watchers.length; i++) {
      ApprovalMonitor.watchers[i].onItems(hostId, []);
    }
  }
}

function errorText(error: Object): string {
  if (error === null || error === undefined) {
    return 'unknown';
  }
  const apiError: HubApiError = error as HubApiError;
  if (apiError.message !== undefined && apiError.message.length > 0) {
    return apiError.message;
  }
  return error.toString();
}
