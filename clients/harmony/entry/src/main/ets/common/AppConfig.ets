/**
 * Hub 连接配置�? *
 * 默认指向开发机�?LAN 地址（hub 默认监听 0.0.0.0:9787）�? * 后续可以在设置页调用 setHubBaseUrl() 覆盖；进程重启后回到默认值�? */
export class AppConfig {
  /** 默认 hub 地址：本�?LAN IP + hub 默认 HTTP 端口�?*/
  static readonly DEFAULT_HUB_BASE_URL: string = 'http://62.234.102.204:24876';

  private static hubBaseUrl: string = AppConfig.DEFAULT_HUB_BASE_URL;

  static getHubBaseUrl(): string {
    return AppConfig.hubBaseUrl;
  }

  /** 归一化后保存：去掉尾�?'/'，空串忽略�?*/
  static setHubBaseUrl(url: string): void {
    const trimmed: string = url.trim();
    if (trimmed.length === 0) {
      return;
    }
    AppConfig.hubBaseUrl = trimmed.endsWith('/') ? trimmed.substring(0, trimmed.length - 1) : trimmed;
  }

  static resetHubBaseUrl(): void {
    AppConfig.hubBaseUrl = AppConfig.DEFAULT_HUB_BASE_URL;
  }
}
