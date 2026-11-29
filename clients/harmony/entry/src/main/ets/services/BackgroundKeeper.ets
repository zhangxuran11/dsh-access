import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { common, Want, WantAgent, wantAgent } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { Session } from '../common/Session';

/**
 * 后台长时任务（连续任务）保活。
 *
 * 任务类型：dataTransfer（BackgroundMode.DATA_TRANSFER）。
 * 权限：ohos.permission.KEEP_BACKGROUND_RUNNING（system_grant / normal，声明即授予，
 *       需要在 module.json5 的 requestPermissions 里声明）。
 * 同时要在 EntryAbility 的 module.json5 配置里声明 "backgroundModes": ["dataTransfer"]。
 *
 * 生命周期：
 * - onWindowStageCreate -> prepare()：提前把长时任务通知用的 WantAgent 建好，
 *   这样 onBackground 里可以「同步」发起申请，不必先 await 再请求；
 * - UIAbility.onBackground()  -> start()（只在已登录时）
 * - UIAbility.onForeground()  -> stop()（回到前台就不再占用后台任务）
 * - UIAbility.onDestroy()     -> stop()
 *
 * 如果系统拒绝（201 权限被拒 / 9800005 场景校验失败 / 9800006 通知校验失败 /
 * 9800004 服务异常等），只记录日志并标记 degraded，轮询仍在进程内继续：
 * 前台通知不受影响，退到后台后的行为取决于系统是否冻结 JS 定时器。
 */

const LOG_DOMAIN: number = 0x0A16;
const LOG_TAG: string = 'BgTask';
const ENTRY_ABILITY: string = 'EntryAbility';
const FALLBACK_BUNDLE_NAME: string = 'com.dsh.access';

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

/**
 * 长时任务被系统/用户取消时的回调（continuousTaskCancel）。
 * 只做状态回落，不重试；重试交给下一次 onBackground。
 */
function onContinuousTaskCancel(info: backgroundTaskManager.ContinuousTaskCancelInfo): void {
  BackgroundKeeper.markCanceled(info.reason);
}

export class BackgroundKeeper {
  private static running: boolean = false;
  private static starting: boolean = false;
  /** true = 申请失败或被系统取消，当前只能靠前台/短时保活。 */
  private static degraded: boolean = false;
  private static listening: boolean = false;
  private static bundleName: string = FALLBACK_BUNDLE_NAME;
  /** 提前建好的 WantAgent（长时任务常驻通知点回 App 用）。 */
  private static agent: WantAgent | null = null;

  /** 是否正在后台长时任务中。 */
  static isRunning(): boolean {
    return BackgroundKeeper.running;
  }

  /** 是否处于降级（申请失败/被系统取消）。 */
  static isDegraded(): boolean {
    return BackgroundKeeper.degraded;
  }

  /**
   * App 启动时预建 WantAgent。
   * 失败只记日志：onBackground 时 start() 会因没有 agent 而降级。
   */
  static async prepare(context: common.UIAbilityContext): Promise<void> {
    const bundle: string = context.abilityInfo.bundleName;
    if (bundle !== undefined && bundle !== null && bundle.length > 0) {
      BackgroundKeeper.bundleName = bundle;
    }
    BackgroundKeeper.agent = await BackgroundKeeper.buildWantAgent();
    if (BackgroundKeeper.agent === null) {
      logError('prepare failed: continuous task will be skipped (no wantAgent)');
    } else {
      logInfo('wantAgent prepared');
    }
  }

  /**
   * 申请 dataTransfer 长时任务。必须在 UIAbility 的回调里调用
   * （stage 模型只允许 UIAbility 申请）。立即发起系统调用，不先 await，
   * 避免 onBackground 的窗口内被挂起。
   */
  static start(context: common.UIAbilityContext): void {
    if (BackgroundKeeper.running || BackgroundKeeper.starting) {
      return;
    }
    if (!Session.isLoggedIn()) {
      logInfo('skip continuous task: not logged in');
      return;
    }
    const agent: WantAgent | null = BackgroundKeeper.agent;
    if (agent === null) {
      BackgroundKeeper.degraded = true;
      logError('skip continuous task: wantAgent not prepared -> foreground-only polling');
      return;
    }
    const mode: backgroundTaskManager.BackgroundMode = backgroundTaskManager.BackgroundMode.DATA_TRANSFER;
    BackgroundKeeper.starting = true;
    logInfo('request continuous task: type=dataTransfer');
    backgroundTaskManager.startBackgroundRunning(context, mode, agent)
      .then(() => {
        BackgroundKeeper.running = true;
        BackgroundKeeper.degraded = false;
        BackgroundKeeper.starting = false;
        logInfo('continuous task started (type=dataTransfer)');
        BackgroundKeeper.listenCancel();
      })
      .catch((error: BusinessError) => {
        BackgroundKeeper.running = false;
        BackgroundKeeper.degraded = true;
        BackgroundKeeper.starting = false;
        // 201 权限被拒 / 9800005 场景校验失败 / 9800006 通知校验失败 等。
        logError('startBackgroundRunning failed: ' + errorText(error as Object)
          + ' -> degraded to foreground-only polling');
      });
  }

  /** 停止长时任务；前台/退出时调用。失败只记日志（任务可能已被系统收回）。 */
  static stop(context: common.UIAbilityContext): void {
    if (!BackgroundKeeper.running) {
      return;
    }
    backgroundTaskManager.stopBackgroundRunning(context)
      .then(() => {
        logInfo('continuous task stopped');
      })
      .catch((error: BusinessError) => {
        logError('stopBackgroundRunning failed: ' + errorText(error as Object));
      })
      .finally(() => {
        BackgroundKeeper.running = false;
        BackgroundKeeper.unlistenCancel();
      });
  }

  /** 系统撤销了长时任务：需要立即知道，避免误以为还能后台轮询。 */
  static markCanceled(reason: number): void {
    BackgroundKeeper.running = false;
    BackgroundKeeper.degraded = true;
    logError('continuous task canceled by system, reason=' + reason.toString()
      + ' -> notification only while app is alive/foreground');
    BackgroundKeeper.unlistenCancel();
  }

  private static listenCancel(): void {
    if (BackgroundKeeper.listening) {
      return;
    }
    try {
      backgroundTaskManager.on('continuousTaskCancel', onContinuousTaskCancel);
      BackgroundKeeper.listening = true;
    } catch (error) {
      // 低版本/不支持该事件时不影响保活本身。
      logError('subscribe continuousTaskCancel failed: ' + errorText(error as Object));
    }
  }

  private static unlistenCancel(): void {
    if (!BackgroundKeeper.listening) {
      return;
    }
    try {
      backgroundTaskManager.off('continuousTaskCancel', onContinuousTaskCancel);
    } catch (error) {
      logError('unsubscribe continuousTaskCancel failed: ' + errorText(error as Object));
    } finally {
      BackgroundKeeper.listening = false;
    }
  }

  /** 长时任务的通知点回 App（不带审批会话语义）。 */
  private static async buildWantAgent(): Promise<WantAgent | null> {
    const want: Want = {
      bundleName: BackgroundKeeper.bundleName,
      abilityName: ENTRY_ABILITY
    };
    const info: wantAgent.WantAgentInfo = {
      wants: [want],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 1
    };
    try {
      return await wantAgent.getWantAgent(info);
    } catch (error) {
      logError('getWantAgent failed: ' + errorText(error as Object));
      return null;
    }
  }
}
