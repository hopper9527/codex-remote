'use strict';
(() => {
  const labels = { running: '进行中', needsApproval: '待确认', idle: '待机', offline: '未连接', unknown: '状态待刷新', completed: '任务完成', approval: '需要确认', failed: '任务失败', interrupted: '任务已停止' };
  window.CodexWorkbench = {
    mount({ api, selectThread, getSelected, filterThreads }) {
      const $ = id => document.getElementById(id);
      const panel = $('workbench-dialog'), list = $('workbench-list'), preview = $('workbench-preview'), notice = $('workbench-status');
      const back = $('workbench-back'), copy = $('workbench-copy'), retry = $('workbench-retry'), copyStatus = $('workbench-copy-status');
      const monitor = new window.CodexActivityMonitor();
      let mode = 'files', thread = null, view = { kind: 'files', path: '', staged: false }, generation = 0;
      let timer = null, loading = false, disposed = false, feed = [], feedNotice = '', feedFailed = false, notifications = false, pollGeneration = 0, copiedContent = '';
      function node(tag, text, cls = '') { const el = document.createElement(tag); if (text !== undefined) el.textContent = text; el.className = cls; return el; }
      function button(text, action, cls = 'workbench-row') { const el = node('button', text, cls); el.type = 'button'; el.addEventListener('click', action); return el; }
      function badge() { const count = monitor.events.filter(item => !item.read).length; $('activity-open').textContent = count ? `任务动态 (${count})` : '任务动态'; }
      function clearContent() { preview.textContent = ''; list.replaceChildren(); copiedContent = ''; copy.hidden = true; copyStatus.textContent = ''; retry.hidden = true; list.setAttribute('aria-busy', 'false'); }
      function close() { generation++; panel.close(); clearContent(); }
      function tabs() {
        for (const tab of ['files', 'git', 'activity']) $('workbench-' + tab).setAttribute('aria-pressed', String(tab === mode));
        $('workbench-readonly').hidden = mode === 'activity';
        back.hidden = mode === 'activity' || (view.kind === 'files' && !view.path) || view.kind === 'git';
        back.textContent = view.kind === 'diff' ? '返回改动列表' : view.kind === 'file' ? '返回目录' : '返回上级目录';
      }
      function parent(path) { return path.split('/').slice(0, -1).join('/'); }
      function goBack() {
        if (view.kind === 'diff') navigate({ kind: 'git', path: '', staged: false });
        else if (view.kind === 'file' || (view.kind === 'files' && view.path)) navigate({ kind: 'files', path: parent(view.path), staged: false });
      }
      async function read(route, render) {
        const ticket = ++generation; clearContent(); tabs(); notice.textContent = '正在读取…'; list.setAttribute('aria-busy', 'true');
        try {
          const body = await api(route);
          if (ticket !== generation || !panel.open || disposed) return;
          render(body);
        } catch (error) {
          if (ticket === generation && panel.open && !disposed) { notice.textContent = error.message || '读取失败，请重试。'; retry.hidden = false; }
        } finally { if (ticket === generation) list.setAttribute('aria-busy', 'false'); }
      }
      function row(title, subtitle, action) {
        const el = button('', action); el.append(node('span', title, 'workbench-row-title'));
        if (subtitle) el.append(node('small', subtitle)); list.append(el);
      }
      function base(operation) { return `/threads/${encodeURIComponent(thread.id)}/workspace/${operation}`; }
      function content(text, empty) { copiedContent = text; preview.textContent = text || empty; copy.hidden = !text; }
      function navigate(next) {
        view = { ...next }; mode = ['git', 'diff'].includes(view.kind) ? 'git' : 'files'; tabs();
        const path = view.path, staged = view.staged;
        if (view.kind === 'files') {
          void read(base('files') + '?path=' + encodeURIComponent(path), body => {
            notice.textContent = `${body.path || '项目根目录'}${body.truncated ? '，当前目录条目较多，仅显示部分' : ''}`;
            for (const item of body.entries) row((item.kind === 'directory' ? '▸ ' : '') + item.name, item.kind === 'directory' ? '目录' : '文本预览', () => navigate({ kind: item.kind === 'directory' ? 'files' : 'file', path: item.path, staged: false }));
            if (!body.entries.length) list.append(node('p', '此目录没有可查看的文件。', 'workbench-empty'));
          });
        } else if (view.kind === 'file') {
          void read(base('file') + '?path=' + encodeURIComponent(path), file => {
            notice.textContent = `${file.path}，${file.size} 字节`; content(file.content, '（空文本文件）');
          });
        } else if (view.kind === 'git') {
          void read(base('git'), body => {
            notice.textContent = `分支：${body.branch}${body.truncated ? '，仅显示部分改动' : ''}`;
            for (const file of body.files) {
              const item = node('div', undefined, 'git-file');
              const caption = file.untracked ? '未跟踪' : `${file.index === ' ' ? '' : '已暂存 '}${file.worktree === ' ' ? '' : '未暂存'}`;
              item.append(node('span', file.path, 'git-file-path'), node('small', caption));
              const openDiff = staged => navigate({ kind: 'diff', path: file.path, staged });
              if (file.untracked || file.worktree !== ' ') item.append(button(file.untracked ? '查看内容' : '未暂存差异', () => openDiff(false), 'secondary-button'));
              if (!file.untracked && file.index !== ' ') item.append(button('已暂存差异', () => openDiff(true), 'secondary-button'));
              list.append(item);
            }
            if (!body.files.length) list.append(node('p', '工作区干净，当前没有文件改动。', 'workbench-empty'));
          });
        } else {
          void read(base('diff') + '?path=' + encodeURIComponent(path) + '&staged=' + (staged ? 1 : 0), diff => {
            notice.textContent = `${diff.path}，${diff.untracked ? '未跟踪文件内容' : diff.staged ? '已暂存差异' : '未暂存差异'}`;
            content(diff.content, '该范围没有文本差异。');
          });
        }
      }
      function openActivityThread(id, fallback) {
        const item = feed.find(value => value.id === id) || (fallback && { id, title: fallback.title });
        if (!item) return;
        monitor.markRead(id); badge(); close(); void selectThread(item);
      }
      function renderActivity() {
        const scroll = list.scrollTop;
        generation++; clearContent(); tabs(); notice.textContent = feedNotice || '页面打开期间检查任务变化；关闭页面后不会离线推送。';
        const unread = monitor.events.filter(item => !item.read);
        if (unread.length) {
          list.append(node('h3', '未读提醒'));
          for (const event of unread) row(labels[event.kind] + '，' + event.title, new Date(event.at).toLocaleTimeString('zh-CN'), () => openActivityThread(event.threadId, event));
          list.append(button('全部标为已读', () => { monitor.markRead(); badge(); renderActivity(); }, 'secondary-button'));
        }
        list.append(node('h3', '跨会话状态'));
        for (const item of feed) row(item.title, `${labels[item.status] || item.status}，${item.project || '普通会话'}`, () => openActivityThread(item.id));
        if (!feed.length) list.append(node('p', loading ? '正在读取任务状态…' : feedFailed ? '未能读取任务状态，请点击刷新。' : '暂无任务状态，可点击刷新。', 'workbench-empty'));
        list.scrollTop = scroll;
      }
      async function poll(force = false) {
        if (disposed || document.hidden || (loading && !force)) return;
        clearTimeout(timer); loading = true; const ticket = ++pollGeneration;
        try {
          const body = await api('/activity'); if (disposed || document.hidden || ticket !== pollGeneration) return;
          if (!Array.isArray(body.threads)) throw Error('任务动态格式不兼容，请更新连接服务。');
          feed = body.threads; feedFailed = false; const events = monitor.observe(feed); badge();
          feedNotice = body.partial ? '部分会话状态待刷新；页面关闭后不会离线推送。' : body.truncated ? '显示最近 60 条会话；页面关闭后不会离线推送。' : '页面打开期间检查任务变化；关闭页面后不会离线推送。';
          $('activity-status').textContent = body.partial ? '部分会话状态待刷新。' : body.truncated ? '显示最近 60 条会话的状态' : '';
          for (const event of events) {
            $('activity-status').textContent = `${labels[event.kind]}：${event.title}`;
            if (notifications && window.Notification?.permission === 'granted') {
              try { const alert = new window.Notification('Codex，' + labels[event.kind], { body: event.title, tag: event.key }); alert.onclick = () => { window.focus(); openActivityThread(event.threadId, event); }; } catch { /* The in-page inbox remains available. */ }
            }
          }
        } catch (error) {
          if (disposed || ticket !== pollGeneration) return;
          feedFailed = true;
          feedNotice = error.status === 401 ? '请先登录后查看任务动态。' : '任务动态暂不可用，点击刷新重试；现有列表可能已过期。';
          $('activity-status').textContent = feedNotice;
        } finally {
          if (ticket === pollGeneration) {
            loading = false;
            if (!disposed && !document.hidden) {
              if (panel.open && mode === 'activity') renderActivity();
              timer = setTimeout(() => void poll(), 7000);
            }
          }
        }
      }
      function open(next) {
        thread = getSelected(); mode = next; generation++;
        $('workbench-title').textContent = next === 'activity' ? '任务动态' : '项目工作台';
        $('workbench-files').disabled = !thread; $('workbench-git').disabled = !thread;
        if (!panel.open) panel.showModal();
        if (mode === 'activity') { void poll(true); renderActivity(); }
        else if (!thread) { clearContent(); tabs(); notice.textContent = '请先选择一条项目会话。'; }
        else navigate({ kind: next, path: '', staged: false });
      }
      function refresh() { if (mode === 'activity') void poll(true); else if (thread) navigate(view); }
      $('workspace-open').addEventListener('click', () => open('files'));
      $('activity-open').addEventListener('click', () => open('activity'));
      $('workbench-files').addEventListener('click', () => open('files'));
      $('workbench-git').addEventListener('click', () => open('git'));
      $('workbench-activity').addEventListener('click', () => open('activity'));
      $('workbench-close').addEventListener('click', close);
      panel.addEventListener('cancel', event => { event.preventDefault(); close(); });
      $('workbench-refresh').addEventListener('click', refresh); retry.addEventListener('click', refresh); back.addEventListener('click', goBack);
      copy.addEventListener('click', async () => {
        const ticket = generation, text = copiedContent; if (!text || !panel.open) return;
        try { await window.navigator.clipboard.writeText(text); if (ticket === generation && panel.open) copyStatus.textContent = '已复制'; }
        catch { if (ticket === generation && panel.open) copyStatus.textContent = '复制未完成，请选中文字复制。'; }
      });
      $('notifications-enable').addEventListener('click', async () => {
        if (!window.Notification) { $('activity-status').textContent = '此浏览器不支持系统提醒，可使用任务动态查看。'; return; }
        try {
          const permission = await window.Notification.requestPermission(); notifications = permission === 'granted';
          $('notifications-enable').textContent = notifications ? '系统提醒已开启' : '开启系统提醒';
          $('activity-status').textContent = notifications ? '页面打开期间可提醒；关闭页面后不会离线推送。' : '系统提醒未授权，任务动态仍可使用。';
        } catch { $('activity-status').textContent = '系统提醒未开启，任务动态仍可使用。'; }
      });
      $('thread-search').addEventListener('input', () => filterThreads($('thread-search').value, $('thread-filter').value));
      $('thread-filter').addEventListener('change', () => filterThreads($('thread-search').value, $('thread-filter').value));
      function pause() { pollGeneration++; loading = false; clearTimeout(timer); }
      document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else void poll(); });
      window.addEventListener('pagehide', () => { disposed = true; pause(); close(); });
      window.addEventListener('pageshow', () => { if (disposed) { disposed = false; void poll(); } });
      void poll();
      return { close, selected(id) { monitor.markRead(id); badge(); generation++; if (panel.open && mode !== 'activity') close(); } };
    }
  };
})();
