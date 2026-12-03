/**
 * 页面间传参的类型（router.pushUrl 的 params 传的是进程内对象，直接当类用）。
 *
 * ArkTS 里 router.getParams() 返回 Object，调用方统一 as 成这里的类，
 * 用类而不是 Record<string, string>，避免索引签名在不同 API 版本上的限制。
 */

/** 主机列表 -> 会话列表。 */
export class HostNavParams {
  hostId: string = '';
  hostName: string = '';
}

/** 会话列表 -> 会话内容。 */
export class ChatNavParams {
  hostId: string = '';
  hostName: string = '';
  sessionId: string = '';
  title: string = '';
}

/** 会话内容 -> 原生视图（ArkWeb 内嵌 hub 的 /h/<hostId>/）。 */
export class NativeViewNavParams {
  hostId: string = '';
  hostName: string = '';
}
