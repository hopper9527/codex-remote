import { asset } from '@kit.AssetStoreKit';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';

// Only the connection credential is secret. Names/addresses live separately
// in app-private Preferences. Never fall back to plaintext on Asset failure.
export class SecureCredentials {
  private encoder: util.TextEncoder = new util.TextEncoder();

  private attributes(id: string): asset.AssetMap {
    const attributes: asset.AssetMap = new Map();
    attributes.set(asset.Tag.ALIAS, this.encoder.encodeInto('codex-remote:' + id));
    return attributes;
  }

  async put(id: string, secret: string): Promise<void> {
    const bytes = this.encoder.encodeInto(secret);
    if (bytes.length < 1 || bytes.length > 1024) throw new Error('连接密钥必须为 1 到 1024 字节。');
    const attributes = this.attributes(id);
    attributes.set(asset.Tag.SECRET, bytes);
    attributes.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED);
    attributes.set(asset.Tag.REQUIRE_PASSWORD_SET, true);
    attributes.set(asset.Tag.SYNC_TYPE, asset.SyncType.NEVER);
    attributes.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
    try { await asset.add(attributes); }
    catch { throw new Error('无法安全保存密钥。请先设置手机锁屏密码并保持解锁；不会以明文保存。'); }
    finally { bytes.fill(0); }
  }

  async get(id: string): Promise<string> {
    const attributes = this.attributes(id);
    attributes.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    let results: asset.AssetMap[];
    try { results = await asset.query(attributes); }
    catch (error) {
      const failure = error as BusinessError;
      if (failure.code === 24000002) return '';
      throw new Error('手机安全存储暂不可用，请解锁后重试。');
    }
    if (!results.length) return '';
    const bytes = results[0].get(asset.Tag.SECRET) as Uint8Array;
    if (!bytes || bytes.length === 0) return '';
    try { return util.TextDecoder.create('utf-8', { ignoreBOM: true }).decodeToString(bytes, { stream: false }); }
    finally { bytes.fill(0); }
  }

  async remove(id: string): Promise<void> {
    try { await asset.remove(this.attributes(id)); }
    catch (error) {
      const failure = error as BusinessError;
      if (failure.code !== 24000002) throw new Error('密钥删除未完成，请稍后重试。');
    }
  }
}
