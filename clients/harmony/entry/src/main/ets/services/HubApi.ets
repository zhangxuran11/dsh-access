import { http } from '@kit.NetworkKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { AppConfig } from '../common/AppConfig';
import { Session } from '../common/Session';

const CONNECT_TIMEOUT_MS: number = 5000;
const READ_TIMEOUT_MS: number = 8000;
const SESSION_COOKIE_NAME: string = 'hub_session';
const LOG_DOMAIN: number = 0x0A11;
const LOG_TAG: string = 'HubApi';
/** @ohos.net.http：客户端禁止跟随重定向时返回的错误码。 */
const REDIRECT_LIMIT_CODE: number = 2300047;

/** 与 hub GET /api/hosts 返回的 hosts[] 元素对应。 */
export class HostInfo {
  hostId: string = '';
  name: string = '';
  connectedAt: string = '';
}

class HostsPayload {
  hosts: HostInfo[] = [];
}

/** POST /api/login 的请求体。 */
class LoginRequest {
  username: string;
  password: string;

  constructor(username: string, password: string) {
    this.username = username;
    this.password = password;
  }
}

/** POST /api/login 的响应体（成功 {"ok":true}，失败 {"ok":false,"error":"..."}）。 */
class LoginAck {
  ok: boolean = false;
  error: string = '';
}

/** 带 HTTP 状态码的 API 错误。 */
export class HubApiError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

function logInfo(message: string): void {
  hilog.info(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

function logError(message: string): void {
  hilog.error(LOG_DOMAIN, LOG_TAG, '%{public}s', message);
}

/** 日志里不落完整会话票据。 */
function redactCookie(text: string): string {
  return text.replace(/hub_session=[^;,"\s]+/g, 'hub_session=<redacted>');
}

/**
 * http.HttpResponse.header 在不同版本里可能是对象，也可能是 JSON 字符串。
 * 统一转成 JSON 文本，便于后续按 key 取值。
 */
function headerToJson(header: Object): string {
  const raw: string = header ? JSON.stringify(header) : '';
  if (raw.length === 0) {
    return '';
  }
  // header 本身就是 JSON 字符串时，JSON.stringify 会再包一层引号。
  if (raw.charAt(0) !== '"') {
    return raw;
  }
  try {
    const inner: Object = JSON.parse(raw) as Object;
    return inner.toString();
  } catch (error) {
    return raw;
  }
}

/**
 * 从响应头 JSON 中取某个头（大小写不敏感，兼容字符串与数组两种值）。
 * 注意：Set-Cookie 可能以 set-cookie / Set-Cookie 两种形式出现。
 */
function readHeaderValue(headerJson: string, name: string): string {
  if (headerJson.length === 0) {
    return '';
  }
  const pattern: RegExp = new RegExp(
    '"' + name + '"\\s*:\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|\\[([^\\]]*)\\])', 'i');
  const matched: RegExpExecArray | null = pattern.exec(headerJson);
  if (!matched) {
    return '';
  }
  if (matched[1] !== undefined) {
    return matched[1];
  }
  const arrayText: string = matched[2] ? matched[2] : '';
  // 数组形式：["a=1; Path=/", "hub_session=..."]，全部取出后交给 pickSessionCookie 查找。
  const itemPattern: RegExp = /"((?:[^"\\]|\\.)*)"/g;
  const items: string[] = [];
  let item: RegExpExecArray | null = itemPattern.exec(arrayText);
  while (item !== null) {
    items.push(item[1]);
    item = itemPattern.exec(arrayText);
  }
  return items.join('; ');
}

/** 取 Set-Cookie：先读响应头，再回退到 HttpResponse.cookies。 */
function readSetCookie(response: http.HttpResponse): string {
  const headerJson: string = headerToJson(response.header);
  const fromHeader: string = readHeaderValue(headerJson, 'set-cookie');
  const fromCookies: string = response.cookies ? response.cookies : '';

  logInfo('response header: ' + redactCookie(headerJson));
  logInfo('set-cookie: header=' + (fromHeader.length > 0 ? redactCookie(fromHeader) : '<missing>')
    + ', cookies=' + (fromCookies.length > 0 ? redactCookie(fromCookies) : '<missing>'));

  return fromHeader.length > 0 ? fromHeader : fromCookies;
}

/** 从 Set-Cookie 原始串中取出 hub_session=... 这一段（不含属性）。 */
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
  if (code === REDIRECT_LIMIT_CODE) {
    return new HubApiError(code, 'hub 返回了重定向，而客户端禁止跟随（' + fallback + '）：' + message);
  }
  return new HubApiError(code, fallback + '：' + message);
}

export class HubApi {
  /**
   * POST /api/login（application/json, body {"password":"..."}）。
   * 该接口成功返回 200 + Set-Cookie，不产生 3xx，避免
   * @ohos.net.http 在 maxRedirects=0 时直接报 2300047。
   */
  static async login(username: string, password: string): Promise<void> {
    const url: string = AppConfig.getHubBaseUrl() + '/api/login';
    const request = http.createHttp();
    const body: string = JSON.stringify(new LoginRequest(username, password));
    try {
      logInfo('POST ' + url);
      const response: http.HttpResponse = await request.request(url, {
        method: http.RequestMethod.POST,
        header: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        extraData: body,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: CONNECT_TIMEOUT_MS,
        readTimeout: READ_TIMEOUT_MS
        // 不设置 maxRedirects：/api/login 设计上不返回 3xx。
        // 万一带了 3xx，默认策略会跟随后把最终状态码与响应头带回来，便于日志定位。
      });
      logInfo('POST /api/login -> HTTP ' + response.responseCode);

      if (response.responseCode === 401) {
        throw new HubApiError(401, '密码不正确，请重试');
      }
      if (response.responseCode === 404) {
        throw new HubApiError(404, 'hub 没有 /api/login（HTTP 404），请更新并重启 hub');
      }
      if (response.responseCode !== 200) {
        throw new HubApiError(response.responseCode, '登录失败（HTTP ' + response.responseCode + '）');
      }

      const setCookie: string = readSetCookie(response);
      const cookie: string = pickSessionCookie(setCookie);
      if (cookie.length === 0) {
        throw new HubApiError(response.responseCode, '登录响应里没有 hub_session cookie');
      }
      const ack: LoginAck = JSON.parse(response.result as string) as LoginAck;
      if (!ack.ok) {
        throw new HubApiError(response.responseCode, '登录失败：' + ack.error);
      }
      Session.setCookie(cookie);
      logInfo('login ok: HTTP 200, hub_session stored (' + cookie.length + ' chars)');
    } catch (error) {
      const apiError: HubApiError = toHubApiError(error as Object, '无法连接 hub');
      logError('login failed: code=' + apiError.code + ', message=' + apiError.message);
      throw apiError;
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
      logInfo('GET /api/hosts -> HTTP ' + response.responseCode);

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
      const apiError: HubApiError = toHubApiError(error as Object, '获取主机列表失败');
      logError('listHosts failed: code=' + apiError.code + ', message=' + apiError.message);
      throw apiError;
    } finally {
      request.destroy();
    }
  }
}
