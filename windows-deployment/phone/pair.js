'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const invite = /^#pair=([a-zA-Z0-9_-]{43})$/.exec(location.hash)?.[1];
  history.replaceState(null, '', '/');
  let shown = false;
  function end(title, message, retry) {
    $('title').textContent = title;
    $('message').textContent = message;
    $('code').hidden = $('warning').hidden = true;
    $('retry').hidden = !retry;
  }
  async function poll(first) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 11000);
    try {
      const response = await fetch(first ? '/pair/start' : '/pair/status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(first ? { invite } : {}), cache: 'no-store', credentials: 'same-origin', signal: controller.signal,
      });
      if (response.status === 410) {
        if (first) return poll(false);
        return end('请重新扫码', '二维码已过期、被拒绝或已经使用。请在电脑上刷新二维码，再用系统相机扫描。', false);
      }
      if (!response.ok) throw Error();
      const data = await response.json();
      if (data.ready) return location.replace('/desktop/');
      if (!/^\d{6}$/.test(data.code)) throw Error();
      if (!shown) {
        $('title').textContent = '请在电脑上确认';
        $('message').textContent = '核对两边的 6 位数字。完全相同才点「允许连接」。';
        $('code').textContent = data.code.slice(0, 3) + ' ' + data.code.slice(3);
        $('code').hidden = $('warning').hidden = false;
        shown = true;
      }
      setTimeout(() => poll(false), 1250);
    } catch {
      shown = false;
      end('暂时无法连接', '确认电脑仍在运行，且手机网络可用。请用系统浏览器打开，允许使用 Cookie。', true);
    } finally { clearTimeout(timeout); }
  }
  $('retry').onclick = () => { $('retry').hidden = true; void poll(false); };
  void poll(Boolean(invite));
})();
