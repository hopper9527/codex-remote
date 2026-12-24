import { rcp } from '@kit.RemoteCommunicationKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { Transport, WireFailure, WireRequest, WireResponse } from './BridgeClient';
import { normalizeAddress, normalizeConnectIp } from './ConnectionRules';

class NativeConnection {
  session: rcp.Session;
  inFlight: number = 0;
  retired: boolean = false;
  closed: boolean = false;
  lastUsedAt: number = Date.now();

  constructor(session: rcp.Session) { this.session = session; }
}

function networkFailure(error: BusinessError, method: string, phase: string): WireFailure {
  const code = error && Number.isSafeInteger(error.code) ? error.code : 0;
  // Only fixed labels and a numeric native code enter diagnostics. Native
  // messages can contain the URL or request headers and must never be logged.
  hilog.warn(0x0000, 'CodexRemoteNet', 'request_failed method=%{public}s phase=%{public}s code=%{public}d', method, phase, code);
  if ([1007900058, 1007900059, 1007900060, 1007900077, 1007900090].includes(code)) {
    return new WireFailure('HTTPS 安全连接未通过，请检查电脑域名、证书和手机日期；应用不会跳过证书验证。', false);
  }
  if ([201, 401, 1007900001, 1007900003, 1007900401, 1007900201].includes(code)) {
    return new WireFailure('手机无法建立此 HTTPS 连接，请检查应用网络权限和电脑地址。', false);
  }
  if (code === 1007900006 || code === 1007900005) {
    return new WireFailure('暂时无法解析电脑域名，请确认手机网络后刷新。', true);
  }
  if (code === 1007900028 || code === 1007900986) {
    return new WireFailure('连接电脑超时，请确认手机网络和电脑在线后刷新。', true);
  }
  if (code === 1007900035) {
    // An interrupted TLS handshake is distinct from a rejected certificate.
    // A subsequent GET may establish a new, fully validated connection.
    return new WireFailure('HTTPS 连接暂时未建立，正在等待网络恢复。', true);
  }
  return new WireFailure('网络连接中断，请确认手机网络和电脑在线后刷新。', true);
}

export class NativeTransport implements Transport {
  private connection: NativeConnection | null = null;
  private connections: Set<NativeConnection> = new Set<NativeConnection>();
  private origin: string = '';
  private closed: boolean = false;
  private readonly connectIp: string;
  private readonly probe: boolean;

  constructor(connectIp: string = '', probe: boolean = false) { this.connectIp = normalizeConnectIp(connectIp); this.probe = probe; }

  async request(input: WireRequest): Promise<WireResponse> {
    const origin = normalizeAddress(input.origin);
    if (this.closed || !input.url.startsWith(origin + '/') || input.origin !== origin ||
      (this.origin !== '' && this.origin !== origin) ||
      (input.method !== 'GET' && input.method !== 'POST') || /[\r\n]/.test(input.bearer)) {
      throw new Error('连接请求无效。');
    }
    if (this.connection && this.connection.inFlight === 0 && Date.now() - this.connection.lastUsedAt >= 20000) {
      // A pooled socket can outlive the phone's WLAN/cellular route while the
      // app is in the background. Replace idle pools before the first read.
      this.connection.retired = true;
      this.closeConnection(this.connection);
      this.connection = null;
    }
    if (!this.connection) {
      try { this.connection = new NativeConnection(rcp.createSession({
        requestConfiguration: {
          transfer: {
            autoRedirect: false,
            timeout: { connectMs: this.probe ? (this.connectIp ? 1500 : 5000) : 10000,
              transferMs: this.probe ? (this.connectIp ? 2500 : 15000) : 30000 }
          },
          security: { remoteValidation: 'system' }
        }
      })); }
      catch (error) { throw networkFailure(error as BusinessError, input.method, 'session'); }
      this.connections.add(this.connection);
      this.origin = origin;
    }
    const connection = this.connection;
    // Credentials belong to the request, never to reusable session defaults.
    const headers: rcp.RequestHeaders = {
      'content-type': 'application/json',
      'accept': 'application/json',
      'origin': origin
    };
    if (input.bearer) headers['authorization'] = 'Bearer ' + input.bearer;
    let phase = 'request';
    connection.inFlight++;
    connection.lastUsedAt = Date.now();
    try {
      const request = input.method === 'POST' ?
        new rcp.Request(input.url, 'POST', headers, input.body) :
        new rcp.Request(input.url, 'GET', headers);
      if (this.connectIp) {
        // Keep the URL, TLS server name and HTTP origin unchanged. Only this
        // profile's connection routing uses the explicitly chosen LAN IP.
        const authority = /^https:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]+))?$/.exec(origin);
        if (!authority) throw new Error('局域网连接地址无效。');
        const host = authority[1].startsWith('[') ? authority[1].slice(1, -1) : authority[1];
        const rule: rcp.StaticDnsRule = {
          host, port: authority[2] ? Number(authority[2]) : 443, ipAddresses: [this.connectIp]
        };
        request.configuration = { dns: { dnsRules: [rule] } };
      }
      phase = 'fetch';
      const response = await connection.session.fetch(request);
      if (this.closed) throw new Error('连接已关闭。');
      const result = new WireResponse();
      result.status = response.statusCode;
      if (result.status >= 300 && result.status < 400) return result;
      if (response.body && response.body.byteLength > 4 * 1024 * 1024) {
        throw new WireFailure('电脑返回的数据过大，请缩小读取范围后再试。', false);
      }
      phase = 'decode';
      result.body = response.toString() || '';
      return result;
    }
    catch (error) {
      // Retire only the failing session. Another request may already have
      // created a replacement. Existing requests (especially writes) finish
      // before this retired session is closed.
      connection.retired = true;
      if (this.connection === connection) this.connection = null;
      if (this.closed) throw new Error('连接已关闭。');
      if (error instanceof WireFailure) throw error;
      throw networkFailure(error as BusinessError, input.method, phase);
    } finally {
      connection.inFlight--;
      connection.lastUsedAt = Date.now();
      if (connection.retired && connection.inFlight === 0) this.closeConnection(connection);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connection = null;
    for (const connection of this.connections.values()) this.closeConnection(connection);
  }

  prepareForResume(): void {
    if (this.closed || !this.connection) return;
    const connection = this.connection;
    this.connection = null;
    connection.retired = true;
    // Existing requests finish on their original pool. A foreground read can
    // immediately create a new one without aborting an in-flight POST.
    if (connection.inFlight === 0) this.closeConnection(connection);
  }

  private closeConnection(connection: NativeConnection): void {
    if (connection.closed) return;
    connection.closed = true;
    this.connections.delete(connection);
    try { connection.session.close(); } catch { /* The session is already unusable. */ }
  }
}
