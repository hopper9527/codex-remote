import { common } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { connection } from '@kit.NetworkKit';
import { WorkspaceDirectory, WorkspaceFile, WorkspaceGit, WorkspaceDiff, ActivityFeed, ComputerProfile, PendingAnswer, PendingRequest, ThreadDetail, ThreadSummary, ProjectDirectory, QueuedMessage, ModelSettings } from '../model/Types';
import { BridgeClient, BridgeWriteSafety, WireFailure, WireRequest, recoverableReadFailure } from './BridgeClient';
import { normalizeAddress, normalizeConnectIp, validThreadId } from './ConnectionRules';
import { NativeTransport } from './NativeTransport';
import { SecureCredentials } from './SecureCredentials';
import { ImageLoader } from './ImageLoader';
import { DraftBook } from './DraftBook';

class EnvironmentDescriptor { protocol: number = 0; environmentId: string = ''; }
class RouteIdentity { profileId: string = ''; environmentId: string = ''; accountScope: string = ''; }

class InitialThreadList {
  threads: ThreadSummary[];
  until: number;

  constructor(threads: ThreadSummary[], fetchedAt: number) {
    this.threads = threads;
    this.until = fetchedAt + 5000;
  }
}

export class ClientController {
  private context: common.UIAbilityContext;
  private settings: preferences.Preferences | null = null;
  private profiles: ComputerProfile[] = [];
  private credentials: SecureCredentials = new SecureCredentials();
  private clients: Map<string, BridgeClient> = new Map<string, BridgeClient>();
  private imageLoader: ImageLoader = new ImageLoader();
  private loadingClients: Map<string, Promise<BridgeClient>> = new Map<string, Promise<BridgeClient>>();
  private connectingClients: Set<BridgeClient> = new Set<BridgeClient>();
  private initialThreadLists: Map<string, InitialThreadList> = new Map<string, InitialThreadList>();
  private activeRoutes: Map<string, string> = new Map<string, string>();
  private routeCooldown: Map<string, number> = new Map<string, number>();
  private routeSelections: Map<string, Promise<string>> = new Map<string, Promise<string>>();
  private identities: RouteIdentity[] = [];
  private identitySave: Promise<void> = Promise.resolve();
  private identityVersion: number = 0;
  private identityDirty: boolean = false;
  private routeWarning: string = '';
  private draftBook: DraftBook = new DraftBook();
  private draftSave: Promise<void> = Promise.resolve();
  private draftTimer: number = -1;
  private draftDirty: boolean = false;
  private draftDamaged: boolean = false;
  private network: connection.NetConnection | null = null;
  private networkWakeTimer: number = -1;
  draftWarning: string = '';
  private changing: boolean = false;
  private disposed: boolean = false;
  private writeSafetyByOrigin: Map<string, BridgeWriteSafety> = new Map<string, BridgeWriteSafety>();

  constructor(context: common.UIAbilityContext) { this.context = context; }

  async initialize(): Promise<ComputerProfile[]> {
    this.requireActive();
    this.settings = await preferences.getPreferences(this.context, { name: 'codex_remote_computers_v1' });
    const saved = await this.settings.get('profiles', '');
    this.requireActive();
    if (typeof saved === 'string' && saved) {
      let parsed: ComputerProfile[];
      try { parsed = JSON.parse(saved) as ComputerProfile[]; }
      catch { throw new Error('电脑列表损坏，请保留应用数据并联系维护人员。'); }
      if (!Array.isArray(parsed) || parsed.length > 20 || parsed.some((profile: ComputerProfile) =>
        !profile || typeof profile.id !== 'string' || !validThreadId(profile.id) ||
        typeof profile.name !== 'string' || !profile.name.trim() || profile.name.length > 40 ||
        typeof profile.address !== 'string' || normalizeAddress(profile.address) !== profile.address ||
        (profile.connectIp !== undefined && (typeof profile.connectIp !== 'string' || normalizeConnectIp(profile.connectIp) !== profile.connectIp)))) {
        throw new Error('电脑列表格式不受支持。');
      }
      const ids: Set<string> = new Set<string>();
      const addresses: Set<string> = new Set<string>();
      for (const profile of parsed) {
        const node = profile.address + '\n' + (profile.connectIp || '');
        if (ids.has(profile.id) || addresses.has(node)) throw new Error('电脑列表包含重复项。');
        ids.add(profile.id); addresses.add(node);
      }
      this.profiles = parsed;
    }
    const identities = await this.settings.get('route-identities-v1', '');
    try {
      const parsed = typeof identities === 'string' && identities ? JSON.parse(identities) as RouteIdentity[] : [];
      if (Array.isArray(parsed) && parsed.length <= 20) this.identities = parsed.filter((item: RouteIdentity) => item && validThreadId(item.profileId) &&
        validThreadId(item.environmentId) && typeof item.accountScope === 'string' && /^[a-f0-9]{64}$/.test(item.accountScope));
      for (const item of this.identities) { const profile = this.profiles.find((value: ComputerProfile) => value.id === item.profileId);
        if (profile) { profile.environmentId = item.environmentId; profile.accountScope = item.accountScope; } }
    } catch { this.identities = []; }
    const drafts = await this.settings.get('drafts-v1', '');
    try { if (typeof drafts === 'string') this.draftBook.restore(drafts); }
    catch { this.draftDamaged = true; this.draftWarning = '之前的草稿读取失败，原数据已保留；请先复制当前输入。'; }
    return this.profiles.slice();
  }

  private profile(id: string): ComputerProfile {
    this.requireActive();
    const profile = this.profiles.find((item: ComputerProfile) => item.id === id);
    if (!profile) throw new Error('这台电脑已移除，请返回电脑列表。');
    return profile;
  }

  private async client(id: string): Promise<BridgeClient> {
    this.profile(id); id = this.activeRoutes.get(id) || id;
    this.profile(id);
    const cached = this.clients.get(id);
    if (cached) return cached;
    const loading = this.loadingClients.get(id);
    if (loading) return loading;
    const pending = this.loadClient(id);
    this.loadingClients.set(id, pending);
    try { return await pending; } finally { this.loadingClients.delete(id); }
  }

  private async loadClient(id: string): Promise<BridgeClient> {
    const profile = this.profile(id);
    if (profile.environmentId) await this.checkDescriptor(profile, profile.environmentId);
    const key = await this.credentials.get(id);
    if (!key) throw new Error('未找到这台电脑的连接密钥，请重新添加。');
    if (this.profile(id) !== profile) throw new Error('电脑配置已改变，请重新连接。');
    const connected = this.clients.get(id);
    if (connected) return connected;
    const client = new BridgeClient(profile.address, key, new NativeTransport(profile.connectIp || ''), this.writeSafety(this.safetyKey(profile)));
    this.connectingClients.add(client);
    try {
      if (profile.environmentId) {
        const threads = await client.connect();
        if (this.profile(id) !== profile) throw new Error('电脑配置已改变，请重新连接。');
        this.verifyIdentity(profile, client);
        await this.rememberIdentity(id, client);
        this.initialThreadLists.set(id, new InitialThreadList(threads, Date.now()));
      }
      this.requireActive(); this.clients.set(id, client);
      return client;
    } catch (error) { client.close(); throw error as Error; }
    finally { this.connectingClients.delete(client); }
  }

  private requireActive(): void {
    if (this.disposed) throw new Error('此页面已关闭，请重新打开应用。');
  }

  private writeSafety(address: string): BridgeWriteSafety {
    let safety = this.writeSafetyByOrigin.get(address);
    if (!safety) { safety = new BridgeWriteSafety(); this.writeSafetyByOrigin.set(address, safety); }
    return safety;
  }

  private replaceClient(id: string, client: BridgeClient, threads: ThreadSummary[], fetchedAt: number): void {
    this.requireActive();
    this.imageLoader.clear();
    const previous = this.clients.get(id);
    this.clients.set(id, client);
    this.initialThreadLists.set(id, new InitialThreadList(threads, fetchedAt));
    if (previous && previous !== client) previous.close();
  }

  private safetyKey(profile: ComputerProfile): string { return profile.environmentId && profile.accountScope ? profile.environmentId + ':' + profile.accountScope : profile.address; }

  private verifyIdentity(profile: ComputerProfile, client: BridgeClient): void {
    if (profile.environmentId && (profile.environmentId !== client.environmentId || profile.accountScope !== client.accountScope))
      throw new Error('电脑或账号身份已改变，请重新绑定。');
  }

  private async checkDescriptor(profile: ComputerProfile, expected: string): Promise<void> {
    const transport = new NativeTransport(profile.connectIp || '', true);
    try {
      const request = new WireRequest(); request.origin = profile.address; request.url = profile.address + '/desktop/descriptor';
      const response = await transport.request(request);
      if ([408, 502, 503, 504].includes(response.status)) throw new WireFailure('电脑连接服务暂不可用。', true);
      const value = JSON.parse(response.body) as EnvironmentDescriptor;
      if (response.status !== 200 || !value || value.protocol !== 1 || value.environmentId !== expected) throw new Error('线路对应的电脑身份不一致，未发送登录信息。');
    } finally { transport.close(); }
  }

  private async rememberIdentity(profileId: string, client: BridgeClient): Promise<void> {
    const profile = this.profile(profileId);
    this.verifyIdentity(profile, client);
    if (!client.environmentId || !client.accountScope) return;
    const scope = client.environmentId + ':' + client.accountScope;
    const safety = this.writeSafety(scope);
    client.shareSafety(safety);
    for (const entry of this.clients.entries()) {
      const other = this.profiles.find((value: ComputerProfile) => value.id === entry[0]);
      if (other && this.safetyKey(other) === scope) entry[1].shareSafety(safety);
    }
    profile.environmentId = client.environmentId; profile.accountScope = client.accountScope;
    if (this.draftBook.migrate(profile.id, scope)) { this.draftDirty = true; await this.flushDrafts(); }
    if (!this.identityDirty && this.identities.some((item: RouteIdentity) => item.profileId === profileId && item.environmentId === client.environmentId && item.accountScope === client.accountScope)) return;
    const identity = new RouteIdentity(); identity.profileId = profileId; identity.environmentId = client.environmentId; identity.accountScope = client.accountScope;
    this.identities = this.identities.filter((item: RouteIdentity) => item.profileId !== profileId); this.identities.push(identity);
    if (this.settings && !this.disposed) {
      const settings = this.settings; const value = JSON.stringify(this.identities); const revision = ++this.identityVersion;
      this.identitySave = this.identitySave.then(async (): Promise<void> => {
        await settings.put('route-identities-v1', value); await settings.flush();
        if (revision === this.identityVersion) { this.identityDirty = false; this.routeWarning = ''; }
      }).catch(() => { this.identityDirty = true; this.routeWarning = '线路验证记录尚未保存'; });
      await this.identitySave;
    }
  }

  private async alternateRoute(computerId: string, failedId: string): Promise<string> {
    const base = this.profile(computerId);
    if (!base.environmentId || !base.accountScope || this.writeSafety(this.safetyKey(base)).writes.size) throw new Error('当前没有已验证的备用线路。');
    const candidates = this.profiles.filter((item: ComputerProfile) => item.id !== failedId &&
      (!item.environmentId || (item.environmentId === base.environmentId && item.accountScope === base.accountScope)) &&
      (this.routeCooldown.get(item.id) || 0) <= Date.now());
    candidates.sort((left: ComputerProfile, right: ComputerProfile) => Number(Boolean(right.connectIp)) - Number(Boolean(left.connectIp)));
    for (const route of candidates.slice(0, 3)) {
      try {
        await this.activateRoute(computerId, route);
        return route.id;
      } catch { this.routeCooldown.set(route.id, Date.now() + 30000); }
    }
    throw new Error('当前没有可用的备用线路。');
  }

  private async activateRoute(computerId: string, route: ComputerProfile): Promise<void> {
    const base = this.profile(computerId); const safety = this.writeSafety(this.safetyKey(base));
    if (!base.environmentId || !base.accountScope || safety.writes.size) throw new Error('操作正在提交，或电脑身份尚未验证。');
    await this.checkDescriptor(route, base.environmentId);
    const key = await this.credentials.get(route.id);
    if (!key) throw new Error('未找到备用线路的连接密钥。');
    const candidate = new BridgeClient(route.address, key, new NativeTransport(route.connectIp || ''), safety);
    this.connectingClients.add(candidate);
    try {
      const threads = await candidate.connect();
      if (this.profile(route.id) !== route || this.profile(computerId) !== base) throw new Error('电脑配置已改变。');
      this.verifyIdentity(base, candidate);
      if (safety.writes.size) throw new Error('操作正在提交，稍后重试线路。');
      // An already loaded route may still have its own unknown-result lock.
      // Merge it before replacing its client, and never abort an active write.
      this.clients.get(route.id)?.shareSafety(safety);
      await this.rememberIdentity(route.id, candidate);
      if (safety.writes.size) throw new Error('操作正在提交，稍后重试线路。');
      this.replaceClient(route.id, candidate, threads, Date.now());
      for (const item of this.profiles) if (this.safetyKey(item) === this.safetyKey(base)) this.activeRoutes.set(item.id, route.id);
    } finally { this.connectingClients.delete(candidate); if (this.clients.get(route.id) !== candidate) candidate.close(); }
  }

  verifiedRoutes(id: string): ComputerProfile[] {
    const base = this.profile(id);
    return this.profiles.filter((item: ComputerProfile) => item.id === id || (base.environmentId && this.safetyKey(item) === this.safetyKey(base)));
  }
  groupedComputers(): ComputerProfile[] {
    const groups: Set<string> = new Set<string>();
    return this.profiles.filter((item: ComputerProfile) => { const key = item.environmentId ? this.safetyKey(item) : item.id;
      if (groups.has(key)) return false; groups.add(key); return true; });
  }
  activeRouteId(id: string): string { this.profile(id); return this.activeRoutes.get(id) || id; }
  async selectRoute(id: string, routeId: string): Promise<void> {
    if (!this.verifiedRoutes(id).some((item: ComputerProfile) => item.id === routeId)) throw new Error('请先验证这条线路属于同一台电脑和账号。');
    await this.activateRoute(id, this.profile(routeId));
  }

  private async read<T>(computerId: string, operation: (client: BridgeClient) => Promise<T>): Promise<T> {
    const selected = this.activeRoutes.get(computerId) || computerId;
    try {
      const client = await this.client(computerId);
      const value = await operation(client);
      await this.rememberIdentity(selected, client);
      const selectedProfile = this.profile(selected), requested = this.profile(computerId);
      if (selected !== computerId && requested.environmentId && this.safetyKey(selectedProfile) !== this.safetyKey(requested)) throw new Error('电脑身份已改变，已停止读取。');
      return value;
    } catch (error) {
      if (!recoverableReadFailure(error as Error)) throw error as Error;
      this.routeCooldown.set(selected, Date.now() + 30000);
      const group = this.safetyKey(this.profile(computerId));
      let pending = this.routeSelections.get(group);
      if (!pending) { pending = this.alternateRoute(computerId, selected); this.routeSelections.set(group, pending); }
      try { await pending; } catch { throw error as Error; }
      finally { if (this.routeSelections.get(group) === pending) this.routeSelections.delete(group); }
      return operation(await this.client(computerId));
    }
  }

  routeLabel(id: string): string {
    const profile = this.profile(id); const active = this.profile(this.activeRoutes.get(id) || id);
    const count = profile.environmentId ? this.profiles.filter((item: ComputerProfile) => this.safetyKey(item) === this.safetyKey(profile)).length : 1;
    return (active.connectIp ? '局域网直连' : '公网连接') + (count > 1 ? ' · ' + count.toString() + ' 条已验证线路' : '') +
      (active.id !== id ? ' · 已切换备用线路' : '') + (this.routeWarning ? ' · ' + this.routeWarning : '');
  }
  readDraft(id: string, threadId: string): string { const profile = this.profile(id); return this.draftBook.read(profile.environmentId ? this.safetyKey(profile) : profile.id, threadId); }
  saveDraft(id: string, threadId: string, text: string): void {
    this.draftDirty = true;
    const profile = this.profile(id); this.draftBook.save(profile.environmentId ? this.safetyKey(profile) : profile.id, threadId, text);
    if (this.draftTimer !== -1) clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => { this.draftTimer = -1; this.flushDrafts(); }, 200);
  }
  async flushDrafts(): Promise<void> {
    if (this.draftTimer !== -1) { clearTimeout(this.draftTimer); this.draftTimer = -1; }
    if (!this.settings || !this.draftDirty || this.draftDamaged) return;
    this.draftDirty = false;
    const settings = this.settings; const encoded = this.draftBook.encode();
    this.draftSave = this.draftSave.catch(() => {}).then(async (): Promise<void> => {
      await settings.put('drafts-v1', encoded); await settings.flush(); this.draftWarning = '';
    }).catch(() => { this.draftDirty = true; this.draftWarning = '草稿尚未保存到手机，请先复制输入内容。'; });
    await this.draftSave;
  }

  watchNetwork(wake: () => void): void {
    if (this.network || this.disposed) return;
    const changed = (): void => {
      if (this.networkWakeTimer !== -1) clearTimeout(this.networkWakeTimer);
      this.networkWakeTimer = setTimeout(() => { this.networkWakeTimer = -1; if (!this.disposed) wake(); }, 800);
    };
    try {
      this.network = connection.createNetConnection();
      this.network.on('netAvailable', changed); this.network.on('netLost', changed);
      this.network.register(() => {});
    } catch { this.network = null; }
  }

  dispose(): void {
    if (this.disposed) return;
    this.flushDrafts();
    this.disposed = true;
    if (this.networkWakeTimer !== -1) clearTimeout(this.networkWakeTimer);
    try { this.network?.unregister(() => {}); } catch { /* Already unavailable. */ }
    this.network = null;
    this.imageLoader.close();
    for (const client of this.clients.values()) client.close();
    for (const client of this.connectingClients.values()) client.close();
    this.clients.clear();
    this.connectingClients.clear();
    this.loadingClients.clear();
    this.initialThreadLists.clear();
    this.writeSafetyByOrigin.clear();
  }

  prepareForResume(): void {
    if (this.disposed) return;
    for (const client of this.clients.values()) client.prepareForResume();
  }

  prepareForRetry(id: string): void {
    this.profile(id);
    this.initialThreadLists.delete(id);
    // Reuse the client so an unknown write outcome cannot be acknowledged by
    // a network retry. Other computers keep their own sessions and credentials.
    this.clients.get(this.activeRoutes.get(id) || id)?.prepareForRetry();
  }

  async saveComputer(id: string, name: string, address: string, connectionKey: string, connectIp: string = ''): Promise<ComputerProfile> {
    this.requireActive();
    if (!this.settings || this.changing) throw new Error('请稍后再保存。');
    const label = name.trim();
    const origin = normalizeAddress(address);
    const directIp = normalizeConnectIp(connectIp);
    if (!label || label.length > 40) throw new Error('电脑名称为 1 到 40 个字符。');
    if (this.profiles.some((profile: ComputerProfile) => profile.id !== id && profile.address === origin && (profile.connectIp || '') === directIp)) {
      throw new Error('该连接节点已经添加。');
    }
    if (!id && this.profiles.length >= 20) throw new Error('第一版最多保存 20 台电脑。');
    this.changing = true;
    let candidate: BridgeClient | null = null;
    try {
      const old = id ? this.profile(id) : null;
      if (old && this.writeSafety(this.safetyKey(old)).writes.size) throw new Error('操作正在提交，请等待结果后再编辑线路。');
      if (old && old.address !== origin && !connectionKey.trim()) {
        throw new Error('更改电脑地址时，请重新填写该地址对应的连接密钥。');
      }
      const key = connectionKey.trim() || (old ? await this.credentials.get(id) : '');
      if (!key) throw new Error('请填写这台电脑的连接密钥。');
      this.requireActive();
      const client = new BridgeClient(origin, key, new NativeTransport(directIp), this.writeSafety(origin));
      candidate = client;
      this.connectingClients.add(client);
      const threads = await client.connect();
      const fetchedAt = Date.now();
      this.requireActive();
      const profile = new ComputerProfile();
      profile.id = id || util.generateRandomUUID(true); profile.name = label;
      profile.address = origin; profile.lastConnectedAt = Date.now();
      if (directIp) profile.connectIp = directIp;
      const previousKey = old ? await this.credentials.get(id) : '';
      await this.credentials.put(profile.id, key);
      const next = this.profiles.filter((item: ComputerProfile) => item.id !== profile.id);
      next.push(profile);
      try { await this.settings.put('profiles', JSON.stringify(next)); await this.settings.flush(); }
      catch {
        // Also restore the Preferences cache so a later flush cannot save a
        // profile whose credential was rolled back.
        await this.settings.put('profiles', JSON.stringify(this.profiles));
        if (previousKey) await this.credentials.put(profile.id, previousKey);
        else await this.credentials.remove(profile.id);
        throw new Error('电脑列表保存失败，未完成绑定。');
      }
      this.profiles = next;
      for (const entry of this.activeRoutes.entries()) if (entry[0] === profile.id || entry[1] === profile.id) this.activeRoutes.delete(entry[0]);
      await this.rememberIdentity(profile.id, client);
      this.replaceClient(profile.id, client, threads, fetchedAt);
      this.connectingClients.delete(client);
      candidate = null;
      return profile;
    } finally {
      if (candidate) {
        this.connectingClients.delete(candidate);
        candidate.close();
      }
      this.changing = false;
    }
  }

  async forgetComputer(id: string): Promise<void> {
    if (!this.settings || this.changing) throw new Error('请稍后再操作。');
    const removed = this.profile(id);
    this.changing = true;
    try {
      const next = this.profiles.filter((item: ComputerProfile) => item.id !== id);
      // Failure to delete the credential keeps the profile visible for retry.
      await this.credentials.remove(id);
      this.imageLoader.clear();
      this.clients.get(id)?.close();
      this.clients.delete(id);
      this.initialThreadLists.delete(id); this.activeRoutes.delete(id);
      for (const entry of this.activeRoutes.entries()) if (entry[1] === id) this.activeRoutes.delete(entry[0]);
      this.identities = this.identities.filter((item: RouteIdentity) => item.profileId !== id);
      this.draftBook.remove(id);
      if (removed.environmentId && !next.some((item: ComputerProfile) => this.safetyKey(item) === this.safetyKey(removed))) this.draftBook.remove(this.safetyKey(removed));
      this.draftDirty = true;
      await this.settings.put('route-identities-v1', JSON.stringify(this.identities));
      await this.settings.put('profiles', JSON.stringify(next)); await this.settings.flush();
      this.profiles = next; this.clients.delete(id);
      await this.flushDrafts();
    } finally { this.changing = false; }
  }

  async reconnectComputer(id: string): Promise<void> {
    if (this.changing) throw new Error('请稍后再连接。');
    const profile = this.profile(id);
    if (profile.environmentId) await this.checkDescriptor(profile, profile.environmentId);
    const key = await this.credentials.get(id);
    if (!key) throw new Error('未找到连接密钥，请编辑这台电脑。');
    this.requireActive();
    const safety = this.writeSafety(this.safetyKey(profile));
    if (safety.writes.size) throw new Error('操作正在提交，请等待结果后再连接。');
    const uncertainVersion = safety.uncertainVersion;
    const acknowledged = Array.from(safety.uncertain.values());
    const acknowledgedModels = new Map<string, string>(safety.uncertainModels);
    const client = new BridgeClient(profile.address, key, new NativeTransport(profile.connectIp || ''), safety);
    this.connectingClients.add(client);
    try {
      const threads = await client.connect();
      if (this.profile(id) !== profile) throw new Error('电脑配置已改变，请重新连接。');
      await this.rememberIdentity(id, client);
      // A stop or another node can lose a newer reply for the same thread
      // during this read. In that case require a fresh explicit check and
      // retain every unknown-result lock rather than acknowledging old keys.
      if (safety.uncertainVersion === uncertainVersion) {
        for (const threadId of acknowledged) safety.uncertain.delete(threadId);
        for (const entry of acknowledgedModels.entries()) {
          if (safety.uncertainModels.get(entry[0]) === entry[1]) safety.uncertainModels.delete(entry[0]);
        }
      }
      this.replaceClient(id, client, threads, Date.now());
      for (const item of this.profiles) if (this.safetyKey(item) === this.safetyKey(profile)) this.activeRoutes.set(item.id, id);
    } finally {
      this.connectingClients.delete(client);
      if (this.clients.get(id) !== client) client.close();
    }
  }

  async listThreads(computerId: string, archived: boolean): Promise<ThreadSummary[]> {
    if (!archived) {
      const initial = this.initialThreadLists.get(computerId);
      this.initialThreadLists.delete(computerId);
      if (initial && initial.until > Date.now()) return initial.threads.slice();
    }
    return this.read(computerId, async (active: BridgeClient): Promise<ThreadSummary[]> => {
      const route = this.activeRoutes.get(computerId) || computerId;
      const initial = this.initialThreadLists.get(route); this.initialThreadLists.delete(route);
      if (!archived && initial && initial.until > Date.now()) return initial.threads.slice();
      return active.listThreads(archived);
    });
  }

  async readThread(computerId: string, threadId: string, before: number = -1): Promise<ThreadDetail> {
    // The handoff is only for the first list after a successful handshake.
    // Conversation state and write preflights always come from a fresh request.
    this.initialThreadLists.delete(computerId);
    return this.read(computerId, async (active: BridgeClient): Promise<ThreadDetail> => active.readThread(threadId, before));
  }

  async pollThread(computerId: string, threadId: string): Promise<ThreadDetail> {
    return this.read(computerId, async (active: BridgeClient): Promise<ThreadDetail> => active.pollThread(threadId));
  }

  async readModelSettings(computerId: string, threadId: string): Promise<ModelSettings> {
    return this.read(computerId, async (active: BridgeClient): Promise<ModelSettings> => active.readModelSettings(threadId));
  }

  async updateModelSettings(computerId: string, threadId: string, model: string, updateToken: string): Promise<ModelSettings> {
    return (await this.client(computerId)).updateModelSettings(threadId, model, updateToken, util.generateRandomUUID(true));
  }

  async readImage(computerId: string, threadId: string, imageId: string, force: boolean = false): Promise<string> {
    this.profile(computerId);
    const key = JSON.stringify([computerId, threadId, imageId]);
    return this.imageLoader.read(key, async (): Promise<string> => {
      return (await this.client(computerId)).readImage(threadId, imageId);
    }, force);
  }

  async sendMessage(computerId: string, threadId: string, text: string, controlToken: string): Promise<void> {
    const client = await this.client(computerId);
    await client.sendMessage(threadId, text, controlToken, util.generateRandomUUID(true));
  }

  async interruptThread(computerId: string, threadId: string, interruptToken: string): Promise<void> {
    await (await this.client(computerId)).interruptThread(threadId, interruptToken, util.generateRandomUUID(true));
  }

  async queueMessage(computerId: string, threadId: string, text: string, queueToken: string): Promise<void> {
    await (await this.client(computerId)).queueMessage(threadId, text, queueToken, util.generateRandomUUID(true));
  }

  async removeQueued(computerId: string, threadId: string, queueId: string): Promise<void> {
    await (await this.client(computerId)).removeQueued(threadId, queueId, util.generateRandomUUID(true));
  }

  async resumeQueue(computerId: string, threadId: string): Promise<void> {
    await (await this.client(computerId)).resumeQueue(threadId, util.generateRandomUUID(true));
  }

  async editQueued(computerId: string, threadId: string, message: QueuedMessage, text: string): Promise<void> {
    await (await this.client(computerId)).editQueued(threadId, message, text, util.generateRandomUUID(true));
  }

  async sendQueuedNow(computerId: string, threadId: string, message: QueuedMessage): Promise<void> {
    await (await this.client(computerId)).sendQueuedNow(threadId, message, util.generateRandomUUID(true));
  }

  async deleteThread(computerId: string, threadId: string, displayedDeleteToken: string): Promise<void> {
    this.initialThreadLists.delete(computerId);
    await (await this.client(computerId)).deleteThread(threadId, displayedDeleteToken, util.generateRandomUUID(true));
  }

  async listWorkspace(computerId: string, id: string, path: string = ''): Promise<WorkspaceDirectory> {
    return this.read(computerId, async (active: BridgeClient): Promise<WorkspaceDirectory> => active.listWorkspace(id, path));
  }
  async readWorkspaceFile(computerId: string, id: string, path: string): Promise<WorkspaceFile> {
    return this.read(computerId, async (active: BridgeClient): Promise<WorkspaceFile> => active.readWorkspaceFile(id, path));
  }
  async readWorkspaceGit(computerId: string, id: string): Promise<WorkspaceGit> {
    return this.read(computerId, async (active: BridgeClient): Promise<WorkspaceGit> => active.readWorkspaceGit(id));
  }
  async readWorkspaceDiff(computerId: string, id: string, path: string, staged: boolean): Promise<WorkspaceDiff> {
    return this.read(computerId, async (active: BridgeClient): Promise<WorkspaceDiff> => active.readWorkspaceDiff(id, path, staged));
  }
  async readActivity(computerId: string): Promise<ActivityFeed> {
    return this.read(computerId, async (active: BridgeClient): Promise<ActivityFeed> => active.readActivity());
  }

  async listProjects(computerId: string): Promise<ProjectDirectory[]> {
    return this.read(computerId, async (active: BridgeClient): Promise<ProjectDirectory[]> => active.listProjects());
  }

  async createThread(computerId: string, cwd: string = '', projectId: string = ''): Promise<ThreadSummary> {
    this.initialThreadLists.delete(computerId);
    return (await this.client(computerId)).createThread(cwd, util.generateRandomUUID(true), projectId);
  }

  async openThread(computerId: string, threadId: string): Promise<void> {
    await (await this.client(computerId)).openThread(threadId);
  }

  async decidePending(computerId: string, threadId: string, pending: PendingRequest, decision: string, controlToken: string): Promise<void> {
    await (await this.client(computerId)).decidePending(threadId, pending, decision, controlToken, util.generateRandomUUID(true));
  }

  async answerPending(computerId: string, threadId: string, pending: PendingRequest, answers: PendingAnswer[], controlToken: string): Promise<void> {
    await (await this.client(computerId)).answerPending(threadId, pending, answers, controlToken, util.generateRandomUUID(true));
  }
}
