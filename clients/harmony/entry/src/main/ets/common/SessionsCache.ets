import { SessionGroup } from './SessionModels';

/** 会话列表缓存：返回会话列表页时直接复用，不重新请求。 */
export class SessionsCacheEntry {
  groups: SessionGroup[] = [];
  at: number = 0;
}

export class SessionsCache {
  private static entries: Map<string, SessionsCacheEntry> = new Map();

  static get(hostId: string): SessionsCacheEntry | undefined {
    return SessionsCache.entries.get(hostId);
  }

  static put(hostId: string, groups: SessionGroup[]): void {
    const entry: SessionsCacheEntry = new SessionsCacheEntry();
    entry.groups = groups;
    entry.at = Date.now();
    SessionsCache.entries.set(hostId, entry);
  }

  static clear(): void {
    SessionsCache.entries.clear();
  }
}
