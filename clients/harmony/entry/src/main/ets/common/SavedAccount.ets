import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';

const ALIAS: string = 'dsh-access-login';

function encode(text: string): Uint8Array {
  return new util.TextEncoder().encodeInto(text);
}

function decode(bytes: Uint8Array | undefined): string {
  if (!bytes) {
    return '';
  }
  return util.TextDecoder.create('utf-8').decodeToString(bytes);
}

export interface SavedCredentials {
  username: string;
  password: string;
}

/** 用 Asset Store（系统安全存储）保存上次登录账号密码。 */
export class SavedAccount {
  static async save(username: string, password: string): Promise<void> {
    try {
      await SavedAccount.clear();
      const attrs: asset.AssetMap = new Map();
      attrs.set(asset.Tag.ALIAS, encode(ALIAS));
      attrs.set(asset.Tag.SECRET, encode(password));
      attrs.set(asset.Tag.DATA_LABEL_NORMAL_1, encode(username));
      await asset.add(attrs);
    } catch (error) {
      console.error('SavedAccount.save failed: ' + JSON.stringify(error));
    }
  }

  static async load(): Promise<SavedCredentials | null> {
    try {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, encode(ALIAS));
      query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
      const results: Array<asset.AssetMap> = await asset.query(query);
      if (results.length === 0) {
        return null;
      }
      const username: string = decode(results[0].get(asset.Tag.DATA_LABEL_NORMAL_1) as Uint8Array);
      const password: string = decode(results[0].get(asset.Tag.SECRET) as Uint8Array);
      if (username.length === 0 || password.length === 0) {
        return null;
      }
      return { username: username, password: password };
    } catch (error) {
      console.error('SavedAccount.load failed: ' + JSON.stringify(error));
      return null;
    }
  }

  static async clear(): Promise<void> {
    try {
      const query: asset.AssetMap = new Map();
      query.set(asset.Tag.ALIAS, encode(ALIAS));
      await asset.remove(query);
    } catch (error) {
      // 不存在时忽略
    }
  }
}
