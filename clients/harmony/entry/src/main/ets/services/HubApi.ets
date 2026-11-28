import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';

const CONNECT_TIMEOUT_MS: number = 5000;
const READ_TIMEOUT_MS: number = 8000;
const SESSION_COOKIE_NAME: string = 'hub_session';

/** 与 hub GET /api/hosts 返回的 hosts[] 元素对应。 */
export class HostInfo {
  hostId: string = '';
  name: string = '';
  connectedAt: string = '';
}

class HostsPayload {
  hosts: HostInfo[] = [];
}

/** 带 HTTP 状态码的 API 错误。 */
export class HubApiError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** 从 Set-Cookie 原始串中取出 hub_session=... 这一段。 */
function pickSessionCookie(rawCookies: string): string {
  if (rawCookies.length === 0) {
    return '';
  }
  const parts: string[] = rawCookies.split(';');
  for (let i = 0; i < parts.length; i++) {
    const part: string = parts[i].trim();
    if (part.startsWith(SESSION_COOKIE_NAME + '=')) {
      return part;
    }
  }
  return '';
}

function toHubApiError(error: Object, fallback: string): HubApiError {
  if (error instanceof HubApiError) {
    return error;
  }
  const businessError: BusinessError = error as BusinessError;
  const message: string = businessError.message ? businessError.message : fallback;
  const code: number = businessError.code ? businessError.code : -1;
  return new HubApiError(code, fallback + '：' + message);
}

export class HubApi {
  /**
   * POST /login（application/x-www-form-urlencoded, 字段 password），
   * 从 303 响应的 Set-Cookie 里取出 hub_session 并存入 Session。
   */
  static async login(password: string): Promise<void> {
    const url: string = AppConfig.getHubBaseUrl() + '/login';
    const request = http.createHttp();
    try {
      const response: http.HttpResponse = await request.request(url, {
        method: http.RequestMethod.POST,
        header: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        extraData: 'password=' + encodeURIComponent(password),
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: CONNECT_TIMEOUT_MS,
        readTimeout: READ_TIMEOUT_MS,
        // 不自动跟随 303，否则拿不到 Set-Cookie 且会被 /hosts 的 401 覆盖。
        maxRedirects: 0
      });

      if (response.responseCode === 401) {
        throw new HubApiError(401, '密码不正确，请重试');
      }
      if (response.responseCode !== 303 && response.responseCode !== 302) {
        throw new HubApiError(response.responseCode, '登录失败（HTTP ' + response.responseCode + '）');
      }

      const cookie: string = pickSessionCookie(response.cookies);
      if (cookie.length === 0) {
        throw new HubApiError(response.responseCode, '登录响应里没有 hub_session cookie');
      }
      Session.setCookie(cookie);
    } catch (error) {
      throw toHubApiError(error as Object, '无法连接 hub');
    } finally {
      request.destroy();
    }
  }

  /** GET /api/hosts，需要携带 hub_session。 */
  static async listHosts(): Promise<HostInfo[]> {
    const cookie: string = Session.getCookie();
    if (cookie.length === 0) {
      throw new HubApiError(401, '尚未登录');
    }

    const url: string = AppConfig.getHubBaseUrl() + '/api/hosts';
    const request = http.createHttp();
    try {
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

      if (response.responseCode === 401) {
        Session.clear();
        throw new HubApiError(401, '登录已过期，请重新登录');
      }
      if (response.responseCode !== 200) {
        throw new HubApiError(response.responseCode, '获取主机列表失败（HTTP ' + response.responseCode + '）');
      }

      const text: string = response.result as string;
      const payload: HostsPayload = JSON.parse(text) as HostsPayload;
      const hosts: HostInfo[] | undefined = payload.hosts;
      return hosts ? hosts : [];
    } catch (error) {
      throw toHubApiError(error as Object, '获取主机列表失败');
    } finally {
      request.destroy();
    }
  }
}
