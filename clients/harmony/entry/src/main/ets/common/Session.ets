/**
 * 进程内的会话状态：保存 hub_session cookie。
 *
 * 目前只放内存，杀掉应用后需要重新登录；后续可换 preferences / HUKS 持久化。
 */
export class Session {
  private static cookieValue: string = '';

  static setCookie(cookie: string): void {
    Session.cookieValue = cookie;
  }

  static getCookie(): string {
    return Session.cookieValue;
  }

  static isLoggedIn(): boolean {
    return Session.cookieValue.length > 0;
  }

  static clear(): void {
    Session.cookieValue = '';
  }
}
