import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { RouteIntent } from '../common/RouteIntent';
import { ApprovalMonitor } from '../services/ApprovalMonitor';
import { BackgroundKeeper } from '../services/BackgroundKeeper';
import { NotificationService } from '../services/NotificationService';
import { NativeViewCache } from '../common/NativeViewCache';

const DOMAIN: number = 0x0000;
const TAG: string = 'DSHAccess';

/**
 * 应用入口：
 * - 首启请求通知授权（拒绝不影响登录/聊天，只在主机页与日志提示）；
 * - 通知点击带 Want 过来时记录跳转意图（RouteIntent）；
 * - 前后台切换时启动/停止 dataTransfer 长时任务，保证退到后台还能轮询审批。
 */
export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onCreate');
    NotificationService.attach(this.context);
    RouteIntent.capture(want);
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onDestroy');
    ApprovalMonitor.stopAll();
    BackgroundKeeper.stop(this.context);
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onWindowStageCreate');

    windowStage.loadContent('pages/Index', (err) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'Failed to load the content. Cause: %{public}s', JSON.stringify(err));
        return;
      }
      hilog.info(DOMAIN, TAG, '%{public}s', 'Succeeded in loading the content.');
      ApprovalMonitor.setForeground(true);
      // 预建长时任务通知的 WantAgent，让 onBackground 能立刻发起申请。
      BackgroundKeeper.prepare(this.context);
      // 通知授权框必须在 UI 加载完成之后才能弹；只尝试一次，失败只记日志。
      NotificationService.ensurePermission().then((granted: boolean) => {
        hilog.info(DOMAIN, TAG, 'notification permission: %{public}s', granted ? 'granted' : 'not granted');
      });
    });
  }

  onMemoryLevel(level: AbilityConstant.MemoryLevel): void {
    NativeViewCache.onMemoryLevel(level);
    hilog.info(DOMAIN, TAG, 'memory level: %{public}d, cached native views: %{public}d', level, NativeViewCache.size());
  }

  onWindowStageDestroy(): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onWindowStageDestroy');
  }

  onForeground(): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onForeground');
    ApprovalMonitor.setForeground(true);
    // 回到前台就不再占用长时任务（系统也会显示一条常驻通知）。
    BackgroundKeeper.stop(this.context);
    // 通知点击时若 onNewWant 里还拿不到可用 UI，这里补一次跳转（未登录则继续等待）。
    if (RouteIntent.hasPending()) {
      RouteIntent.openPending();
    }
  }

  onBackground(): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onBackground');
    ApprovalMonitor.setForeground(false);
    // 退到后台时申请 dataTransfer 长时任务；失败自动降级为仅前台通知。
    BackgroundKeeper.start(this.context);
  }

  /** 已在前台/后台时再次被拉起（例如点击审批通知）。 */
  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(DOMAIN, TAG, '%{public}s', 'Ability onNewWant');
    if (RouteIntent.capture(want)) {
      RouteIntent.openPending();
    }
  }
}
