import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';
import { HubApiError } from './HubApi';

/**
 * Host 侧审批桥（connector 的 /dsh-access/approvals）客户端。
 *
 * 全部走 hub 的 /h/<hostId>/dsh-access/approvals 反向代理，普通 HTTP，不碰 WebSocket：
 *   GET  /h/<hostId>/dsh-access/approvals
 *        -> {"ok":true,"value":{"approvals":[{id,sessionId,tool,reason,params,createdAt,expiresAt}]}}
 *   POST /h/<hostId>/dsh-access/approvals/decide
 *        body {"id":"...","decision":"allow"|"deny"}
 *        -> {"ok":true} / 404 未知 id / 409 已决定
 *
 * 鉴权与 SessionApi 相同：带 hub_session cookie。
 */

const CONNECT_TIMEOUT_MS: number = 5000;
const READ_TIMEOUT_MS: number = 8000;
const LOG_DOMAIN: number = 0x0A13;
const LOG_TAG: string = 'ApprovalApi';

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function toApiError(error: Object, fallback: string): HubApiError {
  if (error instanceof HubApiError) {
    return error;
  }
  const businessError: BusinessError = error as BusinessError;
  const message: string = businessError.message ? businessError.message : fallback;
  const code: number = businessError.code ? businessError.code : -1;
  return new HubApiError(code, fallback + '：' + message);
}

// ---------------------------------------------------------------- 线上结构

class WireApproval {
  id: string = '';
  sessionId: string = '';
  tool: string = '';
  reason: string = '';
  createdAt: number = 0;
  expiresAt: number = 0;
}

class WireApprovalsValue {
  approvals: WireApproval[] | null = null;
}

class ListResponse {
  ok: boolean = false;
  value: WireApprovalsValue | null = null;
  error: string = '';
}

class DecideRequest {
  id: string;
  decision: string;

  constructor(id: string, decision: string) {
    this.id = id;
    this.decision = decision;
  }
}

class DecideResponse {
  ok: boolean = false;
  error: string = '';
  outcome: string = '';
}

/** 一张审批卡需要的数据。 */
export class ApprovalItem {
  id: string = '';
  sessionId: string = '';
  tool: string = '';
  reason: string = '';
  createdAt: number = 0;
  expiresAt: number = 0;
}

// ---------------------------------------------------------------- API

export class ApprovalApi {
  /** GET /h/<hostId>/dsh-access/approvals：当前待决请求，按到达顺序。 */
  static async list(hostId: string): Promise<ApprovalItem[]> {
    const cookie: string = Session.getCookie();
    if (cookie.length === 0) {
      throw new HubApiError(401, '尚未登录');
    }

    const url: string = AppConfig.getHubBaseUrl() + '/h/' + encodeURIComponent(hostId)
      + '/dsh-access/approvals';
    const request = http.createHttp();
    try {
      logInfo('GET ' + url);
      const response: http.HttpResponse = await request.request(url, {
        method: http.RequestMethod.GET,
        header: {
          'Cookie': cookie,
          'Accept': 'application/json'
        },
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: CONNECT_TIMEOUT_MS,
        readTimeout: READ_TIMEOUT_MS
      });
      logInfo('GET approvals -> HTTP ' + response.responseCode);

      if (response.responseCode === 401) {
        Session.clear();
        throw new HubApiError(401, '登录已过期，请重新登录');
      }
      if (response.responseCode === 404) {
        throw new HubApiError(404, 'hub 上找不到该主机或审批接口（HTTP 404），请确认主机仍在线');
      }
      if (response.responseCode !== 200) {
        throw new HubApiError(response.responseCode,
          '获取审批列表失败（HTTP ' + response.responseCode.toString() + '）');
      }

      const text: string = response.result as string;
      const parsed: ListResponse = JSON.parse(text) as ListResponse;
      if (parsed === null || parsed === undefined || parsed.ok !== true) {
        const detail: string = parsed !== null && parsed !== undefined ? parsed.error : '';
        throw new HubApiError(response.responseCode,
          '审批列表响应异常' + (detail.length > 0 ? '：' + detail : ''));
      }

      const result: ApprovalItem[] = [];
      const value: WireApprovalsValue | null = parsed.value;
      const wireItems: WireApproval[] | null = value !== null && value !== undefined ? value.approvals : null;
      if (wireItems === null || wireItems === undefined) {
        return result;
      }
      for (let i = 0; i < wireItems.length; i++) {
        const wire: WireApproval = wireItems[i];
        if (wire === null || wire === undefined || wire.id === undefined || wire.id.length === 0) {
          continue;
        }
        const item: ApprovalItem = new ApprovalItem();
        item.id = wire.id;
        item.sessionId = wire.sessionId !== undefined ? wire.sessionId : '';
        item.tool = wire.tool !== undefined && wire.tool.length > 0 ? wire.tool : 'tool';
        item.reason = wire.reason !== undefined ? wire.reason : '';
        item.createdAt = wire.createdAt !== undefined ? wire.createdAt : 0;
        item.expiresAt = wire.expiresAt !== undefined ? wire.expiresAt : 0;
        result.push(item);
      }
      return result;
    } catch (error) {
      const apiError: HubApiError = toApiError(error as Object, '获取审批列表失败');
      logError('list failed: code=' + apiError.code.toString() + ', message=' + apiError.message);
      throw apiError;
    } finally {
      request.destroy();
    }
  }

  /**
   * POST /h/<hostId>/dsh-access/approvals/decide。
   * 409 = 已被其它端/超时处理；调用方刷新列表即可，不要重试。
   */
  static async decide(hostId: string, id: string, decision: string): Promise<void> {
    if (id.length === 0) {
      throw new HubApiError(400, '缺少审批 id');
    }
    const cookie: string = Session.getCookie();
    if (cookie.length === 0) {
      throw new HubApiError(401, '尚未登录');
    }

    const url: string = AppConfig.getHubBaseUrl() + '/h/' + encodeURIComponent(hostId)
      + '/dsh-access/approvals/decide';
    const body: string = JSON.stringify(new DecideRequest(id, decision));
    const request = http.createHttp();
    try {
      // 日志只出现 id/decision，不落 reason/命令参数。
      logInfo('POST decide ' + id + ' -> ' + decision);
      const response: http.HttpResponse = await request.request(url, {
        method: http.RequestMethod.POST,
        header: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Cookie': cookie
        },
        extraData: body,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: CONNECT_TIMEOUT_MS,
        readTimeout: READ_TIMEOUT_MS
      });
      logInfo('POST decide -> HTTP ' + response.responseCode);

      if (response.responseCode === 401) {
        Session.clear();
        throw new HubApiError(401, '登录已过期，请重新登录');
      }
      if (response.responseCode === 404) {
        throw new HubApiError(404, '审批请求不存在或已超时');
      }
      if (response.responseCode === 409) {
        throw new HubApiError(409, '该审批请求已处理');
      }
      if (response.responseCode !== 200) {
        throw new HubApiError(response.responseCode,
          '提交审批失败（HTTP ' + response.responseCode.toString() + '）');
      }

      const text: string = response.result as string;
      const parsed: DecideResponse = JSON.parse(text) as DecideResponse;
      if (parsed === null || parsed === undefined || parsed.ok !== true) {
        const detail: string = parsed !== null && parsed !== undefined ? parsed.error : '';
        throw new HubApiError(response.responseCode,
          '审批失败' + (detail.length > 0 ? '：' + detail : ''));
      }
    } catch (error) {
      const apiError: HubApiError = toApiError(error as Object, '提交审批失败');
      logError('decide failed: code=' + apiError.code.toString() + ', message=' + apiError.message);
      throw apiError;
    } finally {
      request.destroy();
    }
  }
}
