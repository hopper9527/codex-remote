// Platform independent: also exercised by the Node contract tests.
export function normalizeAddress(input: string): string {
  let value = input.trim();
  if (!value || value.length > 500 || /[\s\\?#@\u0000-\u001f\u007f]/.test(value)) {
    throw new Error('请输入电脑的 HTTPS 地址，不要包含登录信息或查询参数。');
  }
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = 'https://' + value;
  const match = /^https:\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(\/.*)?$/i.exec(value);
  if (!match) throw new Error('只支持 HTTPS 地址；证书必须受手机信任。');
  const host = match[1].toLowerCase();
  const port = match[2] || '';
  const path = match[3] || '';
  if (path !== '' && path !== '/' && path !== '/desktop' && path !== '/desktop/') {
    throw new Error('请输入电脑根地址，例如 https://computer.example，不要填写会话路径。');
  }
  if (port && (Number(port) < 1 || Number(port) > 65535)) throw new Error('端口必须在 1 到 65535 之间。');
  if (host.startsWith('[')) {
    const inner = host.slice(1, -1);
    const halves = inner.split('::');
    const groups = halves.filter((half: string) => half.length > 0).join(':').split(':');
    const count = inner === '::' ? 0 : groups.length;
    if (halves.length > 2 || groups.some((group: string) =>
      !(inner === '::' && group === '') && !/^[0-9a-f]{1,4}$/.test(group)) ||
      (halves.length === 2 ? count >= 8 : count !== 8)) throw new Error('IPv6 地址格式不正确。');
  } else if (/^[0-9.]+$/.test(host)) {
    const groups = host.split('.');
    if (groups.length !== 4 || groups.some((group: string) => !/^(0|[1-9][0-9]{0,2})$/.test(group) || Number(group) > 255)) {
      throw new Error('IPv4 地址格式不正确。');
    }
  } else if (host.length > 253 || host.split('.').some((part: string) =>
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) {
    throw new Error('电脑域名格式不正确。');
  }
  return 'https://' + host + (port && Number(port) !== 443 ? ':' + Number(port).toString() : '');
}

export function validThreadId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

// A direct node changes only DNS routing. It never changes the HTTPS origin
// or allows loopback, link-local, public, shorthand or ambiguous IP forms.
export function normalizeConnectIp(input: string): string {
  const value = input.trim();
  if (value === '') return '';
  const parts = value.split('.');
  if (parts.length !== 4 || parts.some((part: string) =>
    !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)) {
    throw new Error('局域网直连 IP 必须是规范的内网 IPv4 地址，或留空使用公网。');
  }
  const first = Number(parts[0]); const second = Number(parts[1]);
  if (!(first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168))) {
    throw new Error('局域网直连仅支持 10.x、172.16–31.x 或 192.168.x 内网地址。');
  }
  return value;
}

export function canSend(status: string, canControl: boolean, archived: boolean, hasPending: boolean, controlToken: string): boolean {
  return status === 'idle' && canControl && !archived && !hasPending && controlToken.length > 0;
}
