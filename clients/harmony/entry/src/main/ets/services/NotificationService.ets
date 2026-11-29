import { notificationManager } from '@kit.NotificationKit';
import { common, Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { ApprovalItem } from './ApprovalApi';

/**
 * 本地通知（审批到达提醒）。
 *
 * 权限模型（HarmonyOS）：
 * - 发布通知不需要在 module.json5 里声明权限，只需用户授权通知（首次调用
 *   requestEnableNotification 弹系统授权框）。用户拒绝后该 API 不能再弹，
 *   只能引导到「应用通知设置」半模态页（openNotificationSettings）。
 * - 本类不申请 ohos.permission.NOTIFICATION_CONTROLLER（system_core，只有
 *   系统通知管理类应用才需要），普通应用发布通知用不到。
 *
 * 通知点击：wantAgent 里带 hostId/hostName/sessionId，App 侧由
 * EntryAbility.onNewWant -> RouteIntent 跳到 pages/Chat。
 */

const LOG_DOMAIN: number = 0x0A14;
const LOG_TAG: string = 'Notify';
const ENTRY_ABILITY: string = 'EntryAbility';
const FALLBACK_BUNDLE_NAME: string = 'com.dsh.access';
/** 审批通知的 id 从这里往上分配；长时任务的通知由系统分配，不会撞。 */
const NOTIFICATION_ID_BASE: number = 10000;
const TITLE_MAX: number = 48;
const TEXT_MAX: number = 120;

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function errorText(error: Object): string {
  const businessError: BusinessError = error as BusinessError;
  const code: number = businessError.code ? businessError.code : -1;
  const message: string = businessError.message ? businessError.message : 'unknown';
  return 'code=' + code.toString() + ', message=' + message;
}

/** 按字符截断，避免把整段命令/参数塞进通知。 */
function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return text.substring(0, max) + '…';
}

export class NotificationService {
  private static context: common.UIAbilityContext | null = null;
  private static bundleName: string = FALLBACK_BUNDLE_NAME;
  /** 本进程是否已经弹过通知授权框；用户拒绝后不再重复弹。 */
  private static permissionAsked: boolean = false;
  /** 最近一次查询到的通知开关状态。 */
  private static enabled: boolean = false;
  private static nextId: number = NOTIFICATION_ID_BASE;

  /** EntryAbility.onCreate 里调用，保存上下文/包名。 */
  static attach(context: common.UIAbilityContext): void {
    NotificationService.context = context;
    const bundle: string = context.abilityInfo.bundleName;
    if (bundle !== undefined && bundle !== null && bundle.length > 0) {
      NotificationService.bundleName = bundle;
    }
  }

  /**
   * 查询通知总开关（用户可在系统设置里随时关闭）。
   * 失败时按「未开启」处理，不影响主流程。
   */
  static async isEnabled(): Promise<boolean> {
    try {
      const value: boolean = await notificationManager.isNotificationEnabled();
      NotificationService.enabled = value;
      return value;
    } catch (error) {
      logError('isNotificationEnabled failed: ' + errorText(error as Object));
      return false;
    }
  }

  /**
   * 首启请求通知授权（只尝试一次）。
   * 返回最终是否已授权；拒绝/异常都只记日志，不打断登录与聊天。
   */
  static async ensurePermission(): Promise<boolean> {
    const context: common.UIAbilityContext | null = NotificationService.context;
    if (context === null) {
      logError('ensurePermission: no UIAbilityContext attached, skip');
      return false;
    }
    if (await NotificationService.isEnabled()) {
      return true;
    }
    if (NotificationService.permissionAsked) {
      logInfo('notification still disabled; permission dialog already asked in this process');
      return false;
    }
    NotificationService.permissionAsked = true;
    try {
      // 该 API 要求 UI 已 loadContent 完成，且在 UI 线程调用；EntryAbility 里已满足。
      await notificationManager.requestEnableNotification(context);
      const granted: boolean = await NotificationService.isEnabled();
      if (granted) {
        logInfo('notification permission granted');
      } else {
        logInfo('notification permission not granted (user rejected)');
      }
      return granted;
    } catch (error) {
      // 1600004 = 通知被关闭 / 用户已拒绝；1600013 = 授权框已经在显示。
      logError('requestEnableNotification failed: ' + errorText(error as Object)
        + ' (1600004 = disabled/rejected, 1600013 = dialog already shown)');
      return false;
    }
  }

  /**
   * 用户在设置/主机页主动开启通知：打开应用通知设置半模态页。
   * openNotificationSettings 从 API 13 起可用，比再次 requestEnableNotification 更可靠。
   */
  static async openSettings(): Promise<boolean> {
    const context: common.UIAbilityContext | null = NotificationService.context;
    if (context === null) {
      logError('openSettings: no UIAbilityContext attached');
      return false;
    }
    try {
      await notificationManager.openNotificationSettings(context);
    } catch (error) {
      logError('openNotificationSettings failed: ' + errorText(error as Object));
      return false;
    }
    return await NotificationService.isEnabled();
  }

  /**
   * 发布一条审批通知，返回通知 id（失败返回 -1）。
   * 标题固定为「需要审批：<tool>」，正文是截断后的 reason，副标题是主机/会话。
   */
  static async publishApproval(item: ApprovalItem, hostId: string, hostName: string): Promise<number> {
    let enabled: boolean = NotificationService.enabled;
    if (!enabled) {
      enabled = await NotificationService.isEnabled();
    }
    if (!enabled) {
      logInfo('skip publish: notification disabled (approval ' + item.id + ')');
      return -1;
    }

    const id: number = NotificationService.nextId;
    NotificationService.nextId = NotificationService.nextId + 1;
    const tool: string = item.tool.length > 0 ? item.tool : 'tool';
    const reason: string = item.reason.length > 0 ? item.reason : '该操作需要你的确认';
    const hostLabel: string = hostName.length > 0 ? hostName : hostId;
    const subtitle: string = item.sessionId.length > 0 ? hostLabel + ' · ' + item.sessionId : hostLabel;

    const content: notificationManager.NotificationContent = {
      notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
      normal: {
        title: truncate('需要审批：' + tool, TITLE_MAX),
        text: truncate(reason, TEXT_MAX),
        additionalText: truncate(subtitle, TEXT_MAX)
      }
    };
    const request: notificationManager.NotificationRequest = {
      id: id,
      content: content,
      tapDismissed: true,
      notificationSlotType: notificationManager.SlotType.SERVICE_INFORMATION
    };

    const agent: WantAgent | null = await NotificationService.buildWantAgent(hostId, hostName, item.sessionId, id);
    if (agent !== null) {
      request.wantAgent = agent;
    } else {
      logError('publish without wantAgent (tap will only open the app by default)');
    }

    try {
      await notificationManager.publish(request);
      logInfo('published approval notification: id=' + id.toString() + ', approval=' + item.id);
      return id;
    } catch (error) {
      // 典型：1600004 用户关闭了通知；不要因此影响审批轮询本身。
      logError('publish failed: ' + errorText(error as Object));
      NotificationService.enabled = false;
      return -1;
    }
  }

  /** 审批已决定/超时消失时，把对应通知撤回。 */
  static async cancel(id: number): Promise<void> {
    if (id < 0) {
      return;
    }
    try {
      await notificationManager.cancel(id);
    } catch (error) {
      logError('cancel notification ' + id.toString() + ' failed: ' + errorText(error as Object));
    }
  }

  /**
   * 构造点击通知后的 WantAgent：拉起 EntryAbility，并把会话参数带过去。
   * requestCode 用通知 id 保证每条通知的 WantAgent 互相独立，否则多条审批通知
   * 会共享同一个 WantAgent，点旧通知可能跳到最新那条的会话。
   *
   * 冷启动时 hub_session 只存在内存里，需要重新登录后才会真正跳到会话页，
   * 见 RouteIntent 的说明。
   */
  private static async buildWantAgent(hostId: string, hostName: string, sessionId: string,
    requestCode: number): Promise<WantAgent | null> {
    const parameters: Record<string, Object> = {
      'hostId': hostId,
      'hostName': hostName,
      'sessionId': sessionId
    };
    const want: Want = {
      bundleName: NotificationService.bundleName,
      abilityName: ENTRY_ABILITY,
      parameters: parameters
    };
    const info: wantAgent.WantAgentInfo = {
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: requestCode
    };
    try {
      return await wantAgent.getWantAgent(info);
    } catch (error) {
      logError('getWantAgent failed: ' + errorText(error as Object));
      return null;
    }
  }
}
