import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';
import { AppConfig } from './AppConfig';

const STORE_NAME: string = 'dsh_access';
const KEY_HUB: string = 'hubBaseUrl';

/** 持久化 hub 地址（重启后仍在）。 */
export class HubStore {
  static async load(context: common.UIAbilityContext): Promise<string> {
    try {
      const store = await preferences.getPreferences(context, STORE_NAME);
      const value = await store.get(KEY_HUB, AppConfig.DEFAULT_HUB_BASE_URL);
      const hub: string = typeof value === 'string' ? value : AppConfig.DEFAULT_HUB_BASE_URL;
      if (hub.trim().length > 0) {
        AppConfig.setHubBaseUrl(hub);
      }
    } catch (error) {
      console.error('HubStore.load failed: ' + JSON.stringify(error));
    }
    return AppConfig.getHubBaseUrl();
  }

  static async save(context: common.UIAbilityContext, url: string): Promise<string> {
    AppConfig.setHubBaseUrl(url);
    try {
      const store = await preferences.getPreferences(context, STORE_NAME);
      await store.put(KEY_HUB, AppConfig.getHubBaseUrl());
      await store.flush();
    } catch (error) {
      console.error('HubStore.save failed: ' + JSON.stringify(error));
    }
    return AppConfig.getHubBaseUrl();
  }
}
