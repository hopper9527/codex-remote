'use strict';

(() => {
  const paired = document.documentElement?.dataset?.pairing === 'true';
  const $ = id => document.getElementById(id);
  const ui = Object.fromEntries(['app', 'connection', 'refresh-list', 'tab-current', 'tab-archived', 'list-summary', 'threads',
    'empty-detail', 'conversation', 'back', 'thread-title', 'thread-project', 'thread-status', 'stop-turn', 'notice', 'history', 'older',
    'history-summary', 'messages', 'new-messages', 'open-panel', 'open-thread', 'open-description', 'local-fork', 'local-new', 'composer', 'message', 'composer-hint',
    'send', 'login-panel', 'login-message', 'retry-login', 'pending-panel', 'pending-requests',
    'image-viewer', 'image-title', 'image-stage', 'image-full', 'image-zoom', 'image-close',
    'composer-plus', 'composer-menu', 'model-settings', 'model-dialog', 'model-close', 'model-current',
    'model-status', 'model-options', 'model-refresh', 'model-apply', 'queue-panel', 'queue-summary', 'queue-refresh',
    'queue-messages', 'queue-editor', 'queue-edit-text', 'queue-edit-status', 'queue-edit-cancel', 'queue-save',
    'queue-status', 'queue-resume'].map(id => [id, $(id)]));
  const state = { activityOpen: new Set(), archived: false, threads: [], selected: null, messages: [], olderCursor: null, totalMessages: 0,
    busy: false, loadingOlder: false, selection: 0, jwt: null, expiresAt: 0, authPromise: null,
    timer: null, polling: false, lastPollAt: 0, drafts: new Map(), uncertain: new Map(), notice: '', readNotice: null,
    pendingKey: '', pendingControls: [], imageCache: new Map(), imageCards: new Map(), imageLoads: 0,
    modelEpoch: 0, modelLoading: false, modelSaving: false, modelSettings: null, modelChoice: '', modelUncertain: new Map(),
    queueRows: new Map(), queueEditor: null, queueUnknown: new Map(), queueNotices: new Map(), queueReadErrors: new Map(), queueRefreshing: false,
    controlFresh: false, detailReadSequence: 0, environment: '', capabilities: [], snapshots: new Map(),
    draftKey: '', draftTimer: null, draftDirty: false, draftDamaged: false, draftNotice: '', draftVersions: new Map(),
    readFailures: 0, readPaused: false, pollGeneration: 0 };
  let workbench = null;
  let listQuery = '', listFilter = 'all';
  const statusLabels = { running: '进行中', idle: '待机', offline: '未在电脑打开', needsApproval: '待确认', connected: '已连接' };
  class RequestError extends Error {
    constructor(message, status = 0, uncertain = false, retryable = false) { super(message); this.status = status; this.uncertain = uncertain; this.retryable = retryable; }
  }
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function dateValue(value) {
    if (typeof value === 'number') return new Date(value < 1e12 ? value * 1000 : value);
    return new Date(value);
  }
  function timeLabel(value, short = false) {
    if (value === undefined || value === null) return '';
    const date = dateValue(value);
    if (!Number.isFinite(date.getTime())) return '';
    return short ? date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
      : date.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  function projectLabel(thread) {
    if (typeof thread.project === 'string' && thread.project) return thread.project;
    return typeof thread.cwd === 'string' ? thread.cwd.split(/[\\/]/).filter(Boolean).pop() || thread.cwd : '';
  }
  function setConnection(text, kind = '') { ui.connection.textContent = text; ui.connection.className = `connection ${kind}`; }
  function showLogin(message) {
    workbench?.close();
    state.imageCache.clear();
    ui['image-viewer'].close(); ui['image-full'].removeAttribute('src');
    closeModelSettings();
    ui['login-message'].textContent = message;
    ui['login-panel'].hidden = false;
    setConnection('需要登录', 'error');
    clearTimeout(state.timer);
  }
  function renderNotice() {
    const readError = state.readNotice?.selection === state.selection ? state.readNotice.text : '';
    const text = [state.notice, readError, state.draftNotice].filter(Boolean).join('\n');
    ui.notice.textContent = text; ui.notice.hidden = !text;
  }
  function showNotice(text) { state.notice = text; renderNotice(); }
  function errorText(error) { return error instanceof Error ? error.message : '连接失败，请稍后刷新。'; }
  function jwtExpiration(token) {
    try {
      const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
      return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
    } catch { return 0; }
  }
  async function fetchJsonOnce(path, options = {}) {
    const controller = new AbortController();
    const write = options.method && options.method !== 'GET';
    const timer = setTimeout(() => controller.abort(), write ? 45000 : 30000);
    try {
      const response = await fetch(path, { ...options, signal: controller.signal, credentials: paired ? 'same-origin' : 'omit', cache: 'no-store' });
      let body;
      try { body = await response.json(); }
      catch (error) { throw new RequestError('服务器返回了无法读取的结果，请刷新确认。', response.status, Boolean(write),
        !write && ([408, 502, 503, 504].includes(response.status) ||
          (response.ok && ['TypeError', 'AbortError'].includes(error?.name)))); }
      if (!response.ok) {
        if (response.status === 401) throw new RequestError(paired ? '连接已结束，请在电脑上重新生成二维码。' : '登录已失效，请回到 HAPI 首页登录后重试。', 401);
        const message = typeof body?.message === 'string' && body.message.length < 1000 ? body.message
          : response.status === 409 ? '会话状态已变化，请刷新后再操作。' : '请求未完成，请稍后刷新。';
        throw new RequestError(message, response.status, Boolean(write && (response.status === 408 || response.status >= 500)),
          !write && [408, 502, 503, 504].includes(response.status));
      }
      return body;
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(write
        ? '请求结果尚未确认，已保留输入。请先刷新查看最新记录，不要重复提交。'
        : '连接超时或网络暂时不可用，请刷新重试。', 0, Boolean(write), !write);
    } finally { clearTimeout(timer); }
  }
  async function fetchJson(path, options = {}) {
    try { return await fetchJsonOnce(path, options); }
    catch (error) {
      // Only safe reads get one bounded transport recovery. Every write keeps
      // its original request ID and is dispatched once, including login POSTs.
      if ((options.method && options.method !== 'GET') || !error.retryable) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
      return fetchJsonOnce(path, options);
    }
  }
  async function getJwt() {
    if (state.jwt && state.expiresAt > Date.now() + 60000) return state.jwt;
    if (state.authPromise) return state.authPromise;
    state.authPromise = (async () => {
      let accessToken;
      try { accessToken = localStorage.getItem(`hapi_access_token::${location.origin}`); } catch { /* Login UI below. */ }
      if (!accessToken) throw new RequestError('请先在 HAPI 首页完成登录，再回到这里继续。', 401);
      const auth = await fetchJson('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accessToken }) });
      if (typeof auth.token !== 'string' || !jwtExpiration(auth.token)) throw new RequestError('暂时无法验证登录，请重新连接。', 401);
      state.jwt = auth.token;
      state.expiresAt = jwtExpiration(auth.token);
      return state.jwt;
    })().finally(() => { state.authPromise = null; });
    return state.authPromise;
  }
  async function api(path, body) {
    const token = paired ? null : await getJwt();
    try {
      return await fetchJson(`/desktop/api${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { ...(paired ? {} : { authorization: 'Bearer ' + token }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (error) {
      if (error.status === 401) { state.jwt = null; state.expiresAt = 0; }
      throw error;
    }
  }
  function adoptEnvironment(body) {
    if (body.environmentId === undefined && body.accountScope === undefined) {
      if (state.environment) throw new RequestError('电脑身份信息缺失，请重新连接。');
      return;
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.environmentId || '') || !/^[a-f0-9]{64}$/.test(body.accountScope || '') ||
        !Array.isArray(body.capabilities) || body.capabilities.length > 20 || body.capabilities.some(item => typeof item !== 'string' || item.length > 80))
      throw new RequestError('电脑身份信息不兼容，请刷新。');
    const identity = body.environmentId + ':' + body.accountScope;
    if (state.environment && state.environment !== identity) throw new RequestError('电脑或账号身份已改变，请重新打开页面。');
    state.capabilities = body.capabilities;
    if (state.environment) return;
    state.environment = identity; state.draftKey = 'codex_remote_drafts_v1::' + identity;
    try {
      const stored = localStorage.getItem(state.draftKey);
      if (!stored) return;
      if (stored.length > 2 * 1024 * 1024) throw Error('oversize');
      const document = JSON.parse(stored);
      if (document?.version !== 1 || !Array.isArray(document.entries) || document.entries.length > 80 || document.entries.some(item =>
        !item || typeof item.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(item.id) || typeof item.text !== 'string' || item.text.length > 65536)) throw Error('invalid');
      for (const item of document.entries) if (!state.drafts.has(item.id)) state.drafts.set(item.id, item.text);
    } catch {
      state.draftDamaged = true; state.draftNotice = '原草稿暂时无法读取，原数据已保留；请先复制当前输入。'; renderNotice();
    }
  }
  function flushDrafts() {
    clearTimeout(state.draftTimer); state.draftTimer = null;
    if (!state.draftKey || !state.draftDirty || state.draftDamaged) return;
    try {
      const entries = [...state.drafts].map(([id, text]) => ({ id, text }));
      while (entries.length > 80 || JSON.stringify(entries).length > 1024 * 1024) entries.shift();
      localStorage.setItem(state.draftKey, JSON.stringify({ version: 1, entries }));
      state.draftDirty = false; state.draftNotice = ''; renderNotice();
    } catch { state.draftNotice = '草稿尚未保存到本机，请先复制输入内容。'; renderNotice(); }
  }
  function saveDraft(id, text) {
    if ((state.drafts.get(id) || '') === text) return;
    state.draftVersions.set(id, (state.draftVersions.get(id) || 0) + 1);
    state.drafts.delete(id); if (text) state.drafts.set(id, text);
    state.draftDirty = true; clearTimeout(state.draftTimer); state.draftTimer = setTimeout(flushDrafts, 200);
  }
  async function actionApi(id, kind, payload) {
    try {
      const result = await api(`/threads/${encodeURIComponent(id)}/${kind}`, payload);
      if (result?.accepted !== true) throw new RequestError('电脑尚未确认收到操作，请刷新核对。', 0, true);
      return result;
    } catch (error) {
      if (error.uncertain && state.capabilities.includes('action-receipts-v1')) {
        try {
          const receipt = await api(`/threads/${encodeURIComponent(id)}/actions/${payload.requestId}`);
          if (receipt?.requestId === payload.requestId && receipt.status === 'accepted' && receipt.kind === kind) return { accepted: true };
        } catch { /* A failed lookup never authorizes another write. */ }
      }
      throw error;
    }
  }
  async function readThread(id, incremental) {
    const cached = state.snapshots.get(id);
    const syncing = incremental && state.capabilities.includes('thread-sync-v1');
    const suffix = syncing ? `?since=${encodeURIComponent(cached?.sync?.cursor || '')}&wait=${cached ? 10000 : 0}` : '';
    const body = await api(`/threads/${encodeURIComponent(id)}${suffix}`);
    if (body?.sync) {
      if (!['snapshot', 'delta'].includes(body.sync.mode) || !/^[a-f0-9-]{36}\.[a-f0-9]{64}$/.test(body.sync.cursor || '')) throw new RequestError('同步位置无效，请刷新。');
      if (body.sync.mode === 'delta') {
        const order = body.sync.order;
        if (!syncing || !cached || body.sync.baseCursor !== cached.sync?.cursor || !Array.isArray(body.messages) ||
            !Array.isArray(order) || order.length > 10000 || new Set(order).size !== order.length || order.some(key => typeof key !== 'string')) return readThread(id, false);
        const messages = new Map();
        for (const item of cached.messages.concat(body.messages)) { if (!item || typeof item.id !== 'string') throw new RequestError('同步消息无效，请刷新。'); messages.set(item.id, item); }
        if (order.some(key => !messages.has(key))) return readThread(id, false);
        body.removedMessageIds = cached.messages.filter(item => !order.includes(item.id)).map(item => item.id);
        body.messages = order.map(key => messages.get(key));
      }
    }
    if (body?.id !== id || !Array.isArray(body.messages)) throw new RequestError('聊天记录暂时无法读取，请刷新。');
    return body;
  }
  function handleError(error, readFailure = false) {
    if (error.status === 401) showLogin(errorText(error));
    else {
      if (readFailure || error.recordReadFailure) { state.readNotice = { selection: state.selection, text: errorText(error) }; renderNotice(); }
      else showNotice(errorText(error));
      setConnection('连接暂时中断', 'error');
    }
  }
  function renderList() {
    ui.threads.replaceChildren();
    const query = listQuery.trim().toLocaleLowerCase();
    const visible = state.threads.filter(thread => (!query || [thread.title, thread.project, thread.cwd].join(' ').toLocaleLowerCase().includes(query)) &&
      (listFilter === 'all' || (listFilter === 'connected' ? thread.status !== 'offline' : thread.status === 'offline')));
    ui['list-summary'].textContent = `${state.archived ? '已归档' : '工作会话'}，${visible.length} / ${state.threads.length} 条`;
    if (!visible.length) { ui.threads.append(element('p', 'list-empty', query || listFilter !== 'all' ? '没有符合筛选条件的会话。' : state.archived ? '暂无归档记录。' : '暂时没有工作会话。')); return; }
    const fragment = document.createDocumentFragment();
    for (const thread of visible) {
      const button = element('button', `thread-item${state.selected?.id === thread.id ? ' selected' : ''}`);
      button.type = 'button';
      if (state.selected?.id === thread.id) button.setAttribute('aria-current', 'true');
      button.append(element('span', 'thread-item-title', thread.title || '未命名会话'));
      const meta = element('span', 'thread-item-meta');
      const stateMeta = element('span', 'thread-item-state');
      stateMeta.append(element('span', '', timeLabel(thread.updatedAt, true)));
      if (thread.canControl) stateMeta.append(element('span', '', statusLabels[thread.status] || '待机'));
      meta.append(element('span', 'thread-item-project', projectLabel(thread)), stateMeta);
      button.append(meta);
      button.addEventListener('click', () => void selectThread(thread));
      fragment.append(button);
    }
    ui.threads.append(fragment);
  }
  async function loadThreads() {
    ui['refresh-list'].disabled = true;
    setConnection('正在连接…');
    const archived = state.archived;
    try {
      const body = await api(`/threads?archived=${archived ? 1 : 0}`);
      if (state.archived !== archived) return;
      if (!Array.isArray(body.threads)) throw new RequestError('会话列表暂时无法读取，请刷新。');
      adoptEnvironment(body); state.readPaused = false;
      state.threads = body.threads;
      renderList();
      ui['login-panel'].hidden = true;
      setConnection('已连接电脑', 'connected');
    } catch (error) {
      if (state.archived !== archived) return;
      handleError(error, true);
      if (!state.threads.length) { ui.threads.replaceChildren(element('p', 'list-empty', errorText(error))); ui['list-summary'].textContent = '会话尚未加载'; }
    } finally { ui['refresh-list'].disabled = false; }
  }
  function nearBottom() { return ui.history.scrollHeight - ui.history.scrollTop - ui.history.clientHeight < 140; }
  function scrollToEnd() { ui.history.scrollTop = ui.history.scrollHeight; ui['new-messages'].hidden = true; }
  function openImage(source, label) {
    ui['image-full'].src = source; ui['image-full'].alt = label;
    ui['image-title'].textContent = label;
    ui['image-stage'].className = 'image-stage'; ui['image-zoom'].textContent = '放大';
    ui['image-viewer'].showModal();
  }
  function renderImage(ref) {
    if (!ref || !/^[a-f0-9]{64}$/.test(ref.id) || typeof ref.label !== 'string' || ref.label.length > 160) return null;
    const threadId = state.selected?.id, selection = state.selection;
    const key = JSON.stringify([threadId, ref.id]);
    const card = element('div', 'image-card');
    const preview = element('img', 'image-thumbnail'); preview.alt = ref.label || '截图'; preview.hidden = true;
    const status = element('p', 'image-status'); status.setAttribute('role', 'status');
    const button = element('button', 'secondary-button', '查看图片'); button.type = 'button';
    const display = source => {
      preview.src = source; preview.hidden = false; button.textContent = '查看大图';
    };
    if (state.imageCache.has(key)) display(state.imageCache.get(key));
    const enlarge = () => { if (!preview.hidden && selection === state.selection) openImage(preview.src, preview.alt); };
    preview.addEventListener('click', enlarge);
    preview.addEventListener('error', () => {
      state.imageCache.delete(key); preview.hidden = true; preview.removeAttribute('src');
      status.textContent = '图片无法显示，请重试或在电脑重新发送。'; button.textContent = '重试图片';
    });
    button.addEventListener('click', async () => {
      if (selection !== state.selection || button.disabled) return;
      if (!preview.hidden) { enlarge(); return; }
      if (state.imageLoads >= 2) { status.textContent = '其他图片正在加载，请稍后重试。'; return; }
      state.imageLoads++; button.disabled = true; status.textContent = '正在加载图片…';
      try {
        const body = await api(`/threads/${encodeURIComponent(threadId)}/images/${ref.id}`);
        if (selection !== state.selection || document.hidden) return;
        if (!body || body.id !== ref.id || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(body.mime) ||
          typeof body.base64 !== 'string' || !body.base64.length || body.base64.length > 2796204 ||
          body.base64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.base64)) throw new RequestError('图片格式或大小无效。');
        const source = `data:${body.mime};base64,${body.base64}`;
        state.imageCache.delete(key); state.imageCache.set(key, source);
        while (state.imageCache.size > 2) state.imageCache.delete(state.imageCache.keys().next().value);
        display(source); status.textContent = '';
      } catch (error) {
        if (selection === state.selection) { status.textContent = errorText(error); button.textContent = '重试图片'; }
      } finally { state.imageLoads--; button.disabled = false; }
    });
    card.append(preview, status, button); return card;
  }
  function inlineText(parent, text) {
    // Text nodes only: HTML is never interpreted; links allow ordinary web URLs.
    const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/g;
    let offset = 0;
    for (const match of text.matchAll(pattern)) {
      parent.append(element('span', '', text.slice(offset, match.index)));
      const token = match[0];
      if (token.startsWith('`')) parent.append(element('code', 'inline-code', token.slice(1,-1)));
      else if (token.startsWith('**')) parent.append(element('strong', '', token.slice(2,-2)));
      else {
        const link = /^\[([^\]]+)\]\((.+)\)$/.exec(token);
        const node = element('a', '', link[1]);
        node.setAttribute('href',link[2]);node.setAttribute('target','_blank');node.setAttribute('rel','noopener noreferrer');
        parent.append(node);
      }
      offset = match.index + token.length;
    }
    parent.append(element('span', '', text.slice(offset)));
  }
  function formattedMessage(text) {
    const body = element('div', 'message-text formatted-text');
    const lines = text.replace(/\r\n/g,'\n').split('\n');
    let codeLines = null; let paragraph = [];
    const flush = () => { if (paragraph.length) { const p=element('p');inlineText(p,paragraph.join('\n'));body.append(p);paragraph=[]; } };
    for (const line of lines) {
      if (/^\s*```/.test(line)) {
        flush();
        if (codeLines !== null) { body.append(element('pre','code-block',codeLines.join('\n')));codeLines=null; }
        else codeLines=[];
      } else if (codeLines !== null) codeLines.push(line);
      else if (!line.trim()) flush();
      else {
        const heading=/^(#{1,6})\s+(.+)$/.exec(line);
        const list=/^\s*([-*]|\d+[.)])\s+(.+)$/.exec(line);
        if (heading || list || line.startsWith('>')) {
          flush();const node=element(heading?'h'+Math.min(heading[1].length+1,6):line.startsWith('>')?'blockquote':'p',list?'list-line':'');
          inlineText(node,heading?heading[2]:list?list[1]+' '+list[2]:line.replace(/^>\s?/,''));body.append(node);
        } else paragraph.push(line);
      }
    }
    if (codeLines !== null) body.append(element('pre','code-block',codeLines.join('\n')));
    flush();return body;
  }
  function renderMessages({ bottom = false, prepend = false } = {}) {
    const top = ui.history.scrollTop;
    const height = ui.history.scrollHeight;
    const fragment = document.createDocumentFragment();
    const nextImageCards = new Map();
    for (const message of state.messages) {
      if (message.role !== 'user' && ['commentary', 'analysis', 'plan', 'activity'].includes(message.phase)) continue;
      const article = element('article', `message ${message.role === 'user' ? 'user' : 'assistant'}`);
      const header = element('div', 'message-header');
      header.append(element('span', 'message-role', message.role === 'user' ? '你' : message.role === 'assistant' ? 'Codex' : '消息'));
      if (message.phase === 'commentary') header.append(element('span', '', '进度'));
      if (message.phase === 'plan') header.append(element('span', '', '计划'));
      article.append(header);
      if (message.phase === 'activity') {
        const details = element('details', 'activity-card');
        details.append(element('summary', '', (message.text || '').split('\n')[0]), formattedMessage(message.text || ''));
        details.open = state.activityOpen.has(message.id);
        details.addEventListener('toggle', () => { if (details.open) state.activityOpen.add(message.id); else state.activityOpen.delete(message.id); });
        article.append(details);
      } else article.append(formattedMessage(message.text || ''));
      for (const ref of (Array.isArray(message.images) ? message.images.slice(0, 6) : [])) {
        const key = JSON.stringify([state.selection, message.id, ref?.id, ref?.label]);
        if (nextImageCards.has(key)) continue;
        const card = state.imageCards.get(key) || renderImage(ref);
        if (card) { nextImageCards.set(key, card); article.append(card); }
      }
      if (timeLabel(message.timestamp)) article.append(element('time', 'message-time', timeLabel(message.timestamp)));
      fragment.append(article);
    }
    if (!state.messages.length) fragment.append(element('p', 'message-empty', '这条会话还没有消息。'));
    ui.messages.replaceChildren(fragment);
    state.imageCards = nextImageCards;
    ui.older.hidden = state.olderCursor === null || state.olderCursor === undefined;
    ui.older.disabled = state.loadingOlder;
    ui['history-summary'].textContent = `已显示 ${state.messages.length}${Number.isFinite(state.totalMessages) ? ` / ${state.totalMessages}` : ''} 条消息`;
    if (bottom) requestAnimationFrame(scrollToEnd);
    else if (prepend) ui.history.scrollTop = top + ui.history.scrollHeight - height;
    else ui.history.scrollTop = top;
  }
  function renderControls() {
    const thread = state.selected;
    if (!thread) return;
    ui['thread-title'].textContent = thread.title || '未命名会话';
    ui['thread-project'].textContent = thread.cwd || projectLabel(thread);
    ui['thread-status'].textContent = thread.archived ? '已归档' : statusLabels[thread.status] || '待机';
    if (thread.localThread) ui['thread-status'].textContent = '独立 · ' + ui['thread-status'].textContent;
    ui['thread-status'].className = `status-badge ${thread.status === 'running' ? 'running' : thread.status === 'idle' ? 'idle' : ''}`;
    const pending = Array.isArray(thread.pendingRequests) && thread.pendingRequests.length > 0;
    const running = thread.status === 'running';
    const needsApproval = pending || thread.status === 'needsApproval';
    const canSend = Boolean(state.controlFresh && !thread.archived && thread.canControl && thread.status === 'idle' && typeof thread.controlToken === 'string' &&
      thread.controlToken && !needsApproval && !state.busy && !state.uncertain.has(thread.id) && !state.modelUncertain.has(thread.id) &&
      !state.queueUnknown.has(thread.id) && !(thread.queue?.source === 'bridge' && thread.queue.messages?.length));
    ui.message.disabled = Boolean(thread.archived || state.busy || running || needsApproval);
    ui.send.disabled = !canSend || !ui.message.value.trim();
    ui.send.textContent = state.busy ? '处理中…' : '发送';
    ui['open-panel'].hidden = Boolean(thread.canControl || thread.archived);
    ui['open-thread'].disabled = state.busy || !state.controlFresh || state.uncertain.has(thread.id);
    if (ui['stop-turn']) {
      ui['stop-turn'].hidden = !thread.canInterrupt || !thread.interruptToken || thread.archived;
      ui['stop-turn'].disabled = state.busy || !state.controlFresh;
    }
    const localEnabled = state.capabilities.includes('local-threads-v1');
    if (localEnabled && ui['open-description']) ui['open-description'].textContent =
      '未连接原会话。可尝试在电脑打开，或创建独立会话。分支会复制已保存的记录，两种方式都在原目录工作。';
    for (const key of ['local-fork', 'local-new']) if (ui[key]) {
      ui[key].hidden = !localEnabled;
      ui[key].disabled = state.busy || !state.controlFresh;
    }
    ui['composer-plus'].disabled = state.busy || thread.archived || Boolean(thread.localThread);
    ui.composer.hidden = needsApproval;
    ui['composer-hint'].textContent = thread.archived ? '已归档记录可查看，请先在电脑恢复后再继续。' : state.busy ? '正在等待电脑确认，请勿重复提交。'
      : !state.controlFresh ? '会话状态尚未重新确认，请刷新后再操作。'
      : needsApproval ? '电脑有待确认操作，请先在电脑处理。'
        : running ? '任务进行中，完成后可继续发送。'
          : state.uncertain.has(thread.id) ? '上一项操作结果尚未确认，请先核对电脑原会话，避免重复提交。'
          : state.modelUncertain.has(thread.id) ? '模型切换结果尚未确认，请打开模型设置并刷新核对。'
          : state.queueUnknown.has(thread.id) ? '待发操作结果尚未确认，请刷新队列核对。'
          : thread.queue?.source === 'bridge' && thread.queue.messages?.length ? '请先处理待发消息，或等待电脑发送。'
          : !thread.canControl ? '先在电脑打开此会话，再继续发送。'
            : '消息会发到电脑上的原会话。';
    renderPending();
    renderQueue();
    updateModelButtons();
  }
  function queueState(thread = state.selected) {
    const source = thread?.queue;
    if (source?.source !== 'bridge' || !Array.isArray(source.messages) || source.messages.length > 100 ||
      source.messages.some(item => !item || typeof item.id !== 'string' || !item.id || item.id.length > 200 ||
        typeof item.text !== 'string' || !['queued', 'sending', 'unknown'].includes(item.status) ||
        typeof item.revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.revision))) return null;
    return source;
  }
  function queueReason(reason) {
    return { stopped: '已停止后续发送', owner_changed: '电脑会话连接已变化', settings_changed: '模型或会话设置已变化',
      result_unknown: '发送结果尚未确认', offline: '电脑暂时未连接', archived: '会话已归档',
      dispatch_rejected: '电脑未接受发送，请刷新核对' }[reason] || '';
  }
  function queueCanEdit(item) {
    return Boolean(state.controlFresh && state.selected && !state.selected.archived && !state.busy && !document.hidden &&
      !state.queueUnknown.has(state.selected.id) && !state.uncertain.has(state.selected.id) && !state.modelUncertain.has(state.selected.id) &&
      queueState()?.messages.some(value => value.id === item.id && value.revision === item.revision && value.status === 'queued'));
  }
  function queueCanSend(item) {
    const thread = state.selected, queue = queueState();
    return queueCanEdit(item) && state.queueEditor?.id !== item.id && thread.canControl && ['idle', 'running'].includes(thread.status) &&
      !(thread.pendingRequests?.length) && !queue.messages.some(value => ['sending', 'unknown'].includes(value.status)) &&
      typeof thread.sendNowToken === 'string' && thread.sendNowToken.length > 0;
  }
  function queueEditMatches() {
    const editor = state.queueEditor;
    return editor && editor.threadId === state.selected?.id && editor.selection === state.selection &&
      queueState()?.messages.some(item => item.id === editor.id && item.revision === editor.revision && item.status === 'queued');
  }
  function textBytes(text) {
    let count = 0;
    for (const char of text) { const point = char.codePointAt(0); count += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4; }
    return count;
  }
  function updateQueueEditor() {
    const editor = state.queueEditor;
    ui['queue-editor'].hidden = !editor || editor.threadId !== state.selected?.id;
    if (ui['queue-editor'].hidden) return;
    const matches = queueEditMatches();
    const valid = ui['queue-edit-text'].value.trim() && textBytes(ui['queue-edit-text'].value) <= 65536;
    ui['queue-save'].disabled = !matches || !valid || ui['queue-edit-text'].value === editor.original ||
      !queueCanEdit({ id: editor.id, revision: editor.revision });
    ui['queue-edit-text'].disabled = state.busy;
    ui['queue-edit-cancel'].disabled = state.busy;
    ui['queue-edit-status'].textContent = !matches ? '这条待发消息已变化，请取消编辑后重新打开。'
      : !valid ? '请填写 64 KiB 内的消息。' : '';
  }
  function cancelQueueEditor() {
    state.queueEditor = null; ui['queue-edit-text'].value = ''; ui['queue-editor'].hidden = true;
  }
  function openQueueEditor(item, selection) {
    if (selection !== state.selection || !queueCanEdit(item)) return;
    if (state.queueEditor?.id === item.id && state.queueEditor?.revision === item.revision) return;
    state.queueEditor = { threadId: state.selected.id, selection, id: item.id, revision: item.revision, original: item.text };
    ui['queue-edit-text'].value = item.text; renderQueue();
  }
  function renderQueue() {
    const queue = queueState(), thread = state.selected;
    ui['queue-panel'].hidden = !queue || !(queue.messages.length || queue.paused || state.queueEditor || state.queueUnknown.has(thread?.id));
    if (!queue) { ui['queue-messages'].replaceChildren(); state.queueRows.clear(); return; }
    ui['queue-summary'].textContent = `电脑待发，${queue.messages.length} 条${queue.paused ? '，已暂停' : ''}`;
    const rows = new Map(), fragment = document.createDocumentFragment();
    for (const item of queue.messages) {
      const key = JSON.stringify([state.selection, item.id, item.revision, item.status, item.reason, item.text]);
      let row = state.queueRows.get(key);
      if (!row) {
        const selection = state.selection;
        const card = element('div', 'queue-item');
        card.append(element('p', 'queue-text', item.text));
        const metadata = element('div', 'queue-item-meta');
        metadata.append(element('span', 'queue-item-status', ({ queued: '待发', sending: '等待电脑确认', unknown: '结果未确认' })[item.status] +
          (queueReason(item.reason) ? `，${queueReason(item.reason)}` : '')));
        const actions = element('div', 'queue-actions');
        const send = element('button', 'queue-action', '立即发送'), edit = element('button', 'queue-action', '编辑'), remove = element('button', 'queue-action queue-remove', '取消发送');
        for (const button of [send, edit, remove]) button.type = 'button';
        send.addEventListener('click', () => { if (selection === state.selection) void queueAction('send', item); });
        edit.addEventListener('click', () => openQueueEditor(item, selection));
        remove.addEventListener('click', () => { if (selection === state.selection) void queueAction('remove', item); });
        actions.append(send, edit, remove); metadata.append(actions); card.append(metadata);
        row = { card, send, edit, remove };
      }
      row.send.disabled = !queueCanSend(item); row.edit.disabled = !queueCanEdit(item) || state.queueEditor?.id === item.id;
      row.remove.disabled = !queueCanEdit(item);
      rows.set(key, row); fragment.append(row.card);
    }
    state.queueRows = rows; ui['queue-messages'].replaceChildren(fragment);
    ui['queue-refresh'].disabled = state.busy || state.queueRefreshing;
    ui['queue-resume'].hidden = !queue.paused;
    ui['queue-resume'].disabled = !state.controlFresh || state.busy || state.uncertain.has(thread.id) || state.queueUnknown.has(thread.id) || !thread.canControl || thread.archived ||
      !(typeof thread.queueToken === 'string' && thread.queueToken) || queue.messages.some(item => item.status !== 'queued');
    const unknown = state.queueUnknown.get(thread.id);
    ui['queue-status'].textContent = unknown
      ? unknown.accepted ? '电脑已接收操作，等待队列更新；不会重复提交。' : '待发操作结果尚未确认，请刷新核对；不会自动重试。'
      : state.queueReadErrors.get(thread.id) || state.queueNotices.get(thread.id) ||
        (queue.paused ? '待发已暂停。核对消息后可继续待发。' : '立即发送会把这条要求交给电脑当前任务。');
    updateQueueEditor();
  }
  function reconcileQueue(thread) {
    const pending = state.queueUnknown.get(thread.id), queue = queueState(thread);
    if (!pending || !queue) return;
    const item = queue.messages.find(value => value.id === pending.queueId);
    const confirmed = pending.kind === 'edit' ? item?.status === 'queued' && item.text === pending.text && item.revision !== pending.revision
      : pending.kind === 'remove' || pending.kind === 'send' ? !item : pending.kind === 'resume' ? queue.paused === false : false;
    if (!confirmed) return;
    state.queueUnknown.delete(thread.id);
    state.queueNotices.set(thread.id, pending.kind === 'edit' ? '待发消息已保存。' : pending.kind === 'remove' ? '已取消这条待发消息。'
      : pending.kind === 'resume' ? '已继续待发。' : '这条消息已离开待发区，请在聊天记录核对。');
    if (['edit', 'remove'].includes(pending.kind) && state.queueEditor?.threadId === thread.id && state.queueEditor.id === pending.queueId &&
      state.queueEditor.revision === pending.revision) cancelQueueEditor();
  }
  async function queueAction(kind, item = null) {
    const thread = state.selected, queue = queueState();
    if (!thread || !queue || state.busy || state.uncertain.has(thread.id) || state.queueUnknown.has(thread.id)) return;
    if (kind === 'send' ? !queueCanSend(item) : kind === 'edit' || kind === 'remove' ? !queueCanEdit(item)
      : kind !== 'resume' || ui['queue-resume'].disabled) return;
    const id = thread.id, selection = state.selection;
    const pending = { kind, queueId: item?.id, revision: item?.revision, requestId: requestId(), accepted: false };
    const payload = { requestId: pending.requestId };
    if (kind === 'resume') payload.queueToken = thread.queueToken;
    else payload.queueId = item.id;
    if (kind === 'send' || kind === 'edit') payload.revision = item.revision;
    if (kind === 'send') payload.sendNowToken = thread.sendNowToken;
    if (kind === 'edit') {
      if (!queueEditMatches() || ui['queue-save'].disabled) return;
      pending.text = ui['queue-edit-text'].value; payload.text = pending.text;
    }
    state.busy = true; state.queueNotices.set(id, '正在等待电脑确认…'); renderControls();
    try {
      const result = await actionApi(id, 'queue/' + kind, payload);
      if (result?.accepted !== true) throw new RequestError('电脑尚未确认待发操作，请刷新核对。', 0, true);
      pending.accepted = true; state.queueUnknown.set(id, pending);
      if (selection === state.selection) {
        try { await refreshSelected(); } catch (error) { if (error.status === 401) showLogin(errorText(error)); }
      }
    } catch (error) {
      if (error.uncertain) state.queueUnknown.set(id, pending);
      else state.queueNotices.set(id, errorText(error));
      if (selection === state.selection) {
        if (error.status === 401) showLogin(errorText(error));
        if (!error.uncertain) { try { await refreshSelected(); } catch { /* Keep the explicit rejection visible. */ } }
      }
    } finally { state.busy = false; renderControls(); schedulePoll(); }
  }
  function closeComposerMenu() {
    ui['composer-menu'].hidden = true;
    ui['composer-plus'].setAttribute('aria-expanded', 'false');
  }
  function closeModelSettings() {
    state.modelEpoch++;
    state.modelSettings = null; state.modelChoice = ''; state.modelLoading = false;
    ui['model-options'].replaceChildren(); ui['model-current'].textContent = ''; ui['model-status'].textContent = '';
    closeComposerMenu(); ui['model-dialog'].close();
  }
  function validModelSettings(body) {
    const validText = value => typeof value === 'string' && value.length <= 200;
    return body && validText(body.model) && body.model.length > 0 && validText(body.effort) &&
      typeof body.canUpdate === 'boolean' && typeof body.updateToken === 'string' && body.updateToken.length <= 200 &&
      (!body.canUpdate || body.updateToken.length > 0) && typeof body.reason === 'string' && body.reason.length <= 1000 &&
      Array.isArray(body.models) && body.models.length <= 200 && body.models.every((model, index) =>
        model && validText(model.id) && model.id.length > 0 && validText(model.name) &&
        typeof model.description === 'string' && model.description.length <= 2000 && validText(model.defaultEffort) &&
        Array.isArray(model.efforts) && model.efforts.length <= 20 && model.efforts.every(validText) &&
        !body.models.slice(0, index).some(previous => previous.id === model.id));
  }
  function updateModelButtons() {
    const settings = state.modelSettings;
    ui['model-apply'].disabled = !state.controlFresh || state.modelLoading || state.modelSaving || !settings?.canUpdate ||
      !settings.updateToken || !settings.models.some(model => model.id === state.modelChoice) || settings.model === state.modelChoice ||
      state.uncertain.has(state.selected?.id) || state.queueUnknown.has(state.selected?.id) || state.modelUncertain.has(state.selected?.id);
    ui['model-apply'].textContent = state.modelSaving ? '正在切换…' : '应用模型';
    ui['model-refresh'].disabled = state.modelLoading || state.modelSaving;
    ui['model-close'].disabled = state.modelSaving;
  }
  function renderModelOptions() {
    const settings = state.modelSettings;
    ui['model-options'].replaceChildren();
    if (!settings) return;
    const current = settings.models.find(model => model.id === settings.model);
    ui['model-current'].textContent = `当前模型：${current?.name || settings.model}`;
    for (const model of settings.models) {
      const label = element('label', 'model-option');
      const radio = element('input'); radio.type = 'radio'; radio.name = 'conversation-model'; radio.value = model.id;
      radio.checked = model.id === state.modelChoice; radio.disabled = !settings.canUpdate || state.modelSaving;
      const copy = element('span', 'model-option-copy');
      copy.append(element('span', 'model-option-name', (model.name || model.id) + (model.id === settings.model ? '（当前）' : '')));
      if (model.description) copy.append(element('span', 'model-option-description', model.description));
      const epoch = state.modelEpoch;
      radio.addEventListener('change', () => {
        if (epoch !== state.modelEpoch || state.modelSaving || !radio.checked) return;
        state.modelChoice = model.id; updateModelButtons();
      });
      label.append(radio, copy); ui['model-options'].append(label);
    }
  }
  async function loadModelSettings() {
    if (!state.selected || state.modelSaving) return;
    const id = state.selected.id, selection = state.selection, epoch = ++state.modelEpoch;
    state.modelLoading = true; state.modelSettings = null; state.modelChoice = '';
    ui['model-current'].textContent = ''; ui['model-options'].replaceChildren();
    ui['model-status'].textContent = '正在读取电脑上的模型设置…'; updateModelButtons();
    try {
      const body = await api(`/threads/${encodeURIComponent(id)}/model-settings`);
      if (epoch !== state.modelEpoch || selection !== state.selection) return;
      if (!validModelSettings(body)) throw new RequestError('电脑返回的模型设置不兼容，请更新电脑连接服务。');
      const previousUnknown = state.modelUncertain.get(id);
      state.modelSettings = body; state.modelChoice = body.model;
      const unknownConfirmed = previousUnknown && body.model === previousUnknown.model && body.canUpdate === true;
      if (unknownConfirmed) state.modelUncertain.delete(id);
      renderModelOptions();
      ui['model-status'].textContent = previousUnknown
        ? `${unknownConfirmed ? '已确认上次模型切换，电脑当前模型' : '上次模型切换结果仍未确认，电脑当前显示'}：${body.models.find(model => model.id === body.model)?.name || body.model}。${body.reason}${unknownConfirmed ? '' : '请在电脑核对后刷新，不会重复提交。'}`
        : body.reason || (body.models.length ? '请选择模型，再点击“应用模型”。' : '当前电脑未提供可切换的模型。');
      renderControls();
    } catch (error) {
      if (epoch === state.modelEpoch && selection === state.selection) {
        ui['model-status'].textContent = errorText(error);
        if (error.status === 401) showLogin(errorText(error));
      }
    } finally { if (epoch === state.modelEpoch) { state.modelLoading = false; updateModelButtons(); } }
  }
  async function openModelSettings() {
    if (!state.selected || state.busy) return;
    closeComposerMenu(); ui['model-dialog'].showModal(); await loadModelSettings();
  }
  async function applyModelSettings() {
    if (ui['model-apply'].disabled || !state.selected || !state.modelSettings) return;
    const id = state.selected.id, selection = state.selection, epoch = state.modelEpoch;
    const model = state.modelChoice, updateToken = state.modelSettings.updateToken;
    const payload = { requestId: requestId(), updateToken, model };
    state.modelSaving = true; state.busy = true;
    ui['model-status'].textContent = '正在等待电脑保存并核对模型…'; updateModelButtons(); renderModelOptions(); renderControls();
    let accepted = false;
    try {
      const result = await api(`/threads/${encodeURIComponent(id)}/model-settings`, payload);
      if (result?.accepted !== true || result.model !== model || typeof result.effort !== 'string') throw new RequestError('电脑尚未确认模型切换，请刷新核对。', 0, true);
      accepted = true;
      const body = await api(`/threads/${encodeURIComponent(id)}/model-settings`);
      if (!validModelSettings(body) || body.model !== model || body.effort !== result.effort) throw new RequestError('模型已提交，但读回结果不一致，请刷新核对电脑当前设置。', 0, true);
      state.modelUncertain.delete(id);
      if (epoch !== state.modelEpoch || selection !== state.selection) return;
      state.modelSettings = body; state.modelChoice = body.model;
      renderModelOptions();
      ui['model-status'].textContent = `已切换为 ${body.models.find(option => option.id === model)?.name || model}，下一条消息生效。`;
    } catch (error) {
      if (accepted || error.uncertain) state.modelUncertain.set(id, { model, requestId: payload.requestId });
      if (epoch === state.modelEpoch && selection === state.selection) {
        state.modelSettings = null; ui['model-options'].replaceChildren();
        if (accepted || error.uncertain) ui['model-current'].textContent = '';
        ui['model-status'].textContent = (accepted || error.uncertain)
          ? '模型切换结果尚未确认。请刷新核对电脑当前模型，不会自动重试。' : errorText(error);
        if (error.status === 401) showLogin(errorText(error));
      }
    } finally {
      state.modelSaving = false; state.busy = false;
      if (epoch === state.modelEpoch) { renderModelOptions(); updateModelButtons(); }
      renderControls(); schedulePoll();
    }
  }
  function requestKey(request) { return JSON.stringify([typeof request.id, request.id, request.method, request.kind,
    request.summary, request.command, request.cwd, request.canAccept, request.canDecline, request.questions]); }
  function pendingCanAct() {
    const thread = state.selected;
    return Boolean(state.controlFresh && thread && !thread.archived && thread.canControl && typeof thread.controlToken === 'string' && thread.controlToken &&
      ['idle', 'needsApproval'].includes(thread.status) && !state.busy && !state.uncertain.has(thread.id) && !state.queueUnknown.has(thread.id) && !state.modelUncertain.has(thread.id));
  }
  function updatePendingButtons() {
    for (const control of state.pendingControls) control.button.disabled = !pendingCanAct() || !control.ready();
  }
  function pendingButton(parent, text, request, decision) {
    const button = element('button', decision === 'accept' ? 'primary-button' : 'secondary-button', text);
    button.type = 'button';
    button.addEventListener('click', () => void submitPending('decisions', request, { decision }));
    state.pendingControls.push({ button, ready: () => true });
    parent.append(button);
  }
  function questionForm(request, parent) {
    const questions = Array.isArray(request.questions) ? request.questions : [];
    if (!questions.length) { parent.append(element('p', 'pending-help', '请在电脑上查看并回答这个问题。')); return; }
    const form = element('form', 'question-form');
    const readers = [];
    for (const [index, question] of questions.entries()) {
      const field = element('fieldset', 'question-field');
      field.append(element('legend', '', question.header || `问题 ${index + 1}`), element('p', 'question-text', question.question || ''));
      const options = Array.isArray(question.options) ? question.options.filter(option => typeof option.label === 'string') : [];
      const radios = [];
      let freeText = null;
      const radioName = `answer-${state.selection}-${state.pendingControls.length}-${index}`;
      for (const option of options) {
        const label = element('label', 'question-option');
        const radio = element('input'); radio.type = 'radio'; radio.name = radioName; radio.value = option.label;
        const copy = element('span', 'option-copy');
        copy.append(element('span', 'option-title', option.label));
        if (option.description) copy.append(element('span', 'option-description', option.description));
        label.append(radio, copy); field.append(label); radios.push(radio);
      }
      let otherRadio = null;
      if (question.isOther && options.length) {
        const label = element('label', 'question-option');
        otherRadio = element('input'); otherRadio.type = 'radio'; otherRadio.name = radioName;
        label.append(otherRadio, element('span', 'option-copy', '自定义回答')); field.append(label);
      }
      if (question.isOther || !options.length) {
        freeText = element('textarea', 'question-free-text');
        freeText.rows = 2; freeText.maxLength = 20000;
        freeText.setAttribute('aria-label', question.header ? `${question.header}：自定义回答` : '自定义回答');
        freeText.placeholder = '输入你的回答…';
        freeText.disabled = Boolean(otherRadio);
        field.append(freeText);
      }
      const changed = () => { if (freeText && otherRadio) freeText.disabled = !otherRadio.checked; updatePendingButtons(); };
      for (const radio of radios.concat(otherRadio ? [otherRadio] : [])) radio.addEventListener('change', changed);
      if (freeText) freeText.addEventListener('input', changed);
      readers.push({ id: String(question.id), read: () => {
        if (freeText && (!options.length || otherRadio?.checked)) return freeText.value.trim();
        return radios.find(radio => radio.checked)?.value || '';
      } });
      form.append(field);
    }
    const button = element('button', 'primary-button', '提交回答'); button.type = 'submit';
    const ready = () => readers.every(reader => reader.read()) && readers.reduce((sum, reader) => sum + reader.read().length, 0) <= 60000;
    state.pendingControls.push({ button, ready });
    form.append(button);
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!ready() || !pendingCanAct()) return;
      const answers = Object.create(null);
      for (const reader of readers) answers[reader.id] = [reader.read()];
      void submitPending('answers', request, { answers });
    });
    parent.append(form);
  }
  function renderPending() {
    const thread = state.selected;
    const requests = Array.isArray(thread?.pendingRequests) ? thread.pendingRequests : [];
    const needed = requests.length > 0 || thread?.status === 'needsApproval';
    ui['pending-panel'].hidden = !needed;
    const key = `${state.selection}:${needed}:${requests.map(requestKey).join('|')}`;
    if (key !== state.pendingKey) {
      state.pendingKey = key; state.pendingControls = [];
      ui['pending-requests'].replaceChildren();
      for (const request of requests) {
        const card = element('div', 'pending-card');
        card.append(element('p', 'pending-summary', request.summary || '电脑有一项待确认操作。'));
        if (request.cwd) card.append(element('p', 'pending-cwd', request.cwd));
        const actions = element('div', 'pending-actions');
        if (request.kind === 'command') {
          if (typeof request.command === 'string' && request.command.trim()) {
            card.append(element('pre', 'pending-command', request.command));
            if (request.canAccept) pendingButton(actions, '允许此命令', request, 'accept');
          } else card.append(element('p', 'pending-help', '命令内容不完整，请在电脑上查看后确认。'));
          if (request.canDecline) pendingButton(actions, '拒绝', request, 'decline');
        } else if (request.kind === 'file') {
          card.append(element('p', 'pending-help', '文件变更请到电脑查看后确认。'));
          if (request.canDecline) pendingButton(actions, '拒绝', request, 'decline');
        } else if (request.kind === 'questions') questionForm(request, card);
        else card.append(element('p', 'pending-help', '此操作请在电脑上确认。'));
        card.append(actions); ui['pending-requests'].append(card);
      }
      if (needed && !requests.length) ui['pending-requests'].append(element('p', 'pending-help', '电脑有待确认操作，请在电脑上查看。'));
    }
    updatePendingButtons();
  }
  async function submitPending(kind, request, fields) {
    if (!pendingCanAct()) return;
    const thread = state.selected;
    if (!(thread.pendingRequests || []).some(current => requestKey(current) === requestKey(request))) return;
    if (kind === 'decisions' && !(fields.decision === 'accept' && request.kind === 'command' && request.canAccept && request.command?.trim() ||
      fields.decision === 'decline' && ['command', 'file'].includes(request.kind) && request.canDecline)) return;
    if (kind === 'answers' && request.kind !== 'questions') return;
    const selection = state.selection;
    const payload = { requestId: requestId(), controlToken: thread.controlToken, pendingRequestId: request.id,
      ...(kind === 'decisions' ? { method: request.method } : {}), ...fields };
    state.busy = true; showNotice(''); renderControls();
    try {
      await actionApi(thread.id, kind, payload);
      state.uncertain.delete(thread.id);
      if (selection === state.selection) {
        showNotice(kind === 'answers' ? '回答已提交，正在等待电脑更新。' : '已提交你的选择，正在等待电脑更新。');
        try { await refreshSelected(); } catch (error) { handleError(error); }
      }
    } catch (error) {
      if (error.uncertain) state.uncertain.set(thread.id, { requestId: payload.requestId, kind });
      if (selection === state.selection) handleError(error);
    } finally { state.busy = false; renderControls(); schedulePoll(); }
  }
  function mergeMessages(previous, incoming) {
    const merged = new Map();
    for (const message of previous.concat(incoming)) {
      if (message && typeof message.id === 'string') merged.set(message.id, message);
    }
    return [...merged.values()];
  }
  async function refreshSelected({ initial = false, incremental = false } = {}) {
    const selection = state.selection;
    const id = state.selected?.id;
    if (!id) return;
    const readSequence = ++state.detailReadSequence;
    const bottom = initial || nearBottom();
    try {
    const body = await readThread(id, incremental);
    if (selection !== state.selection || readSequence !== state.detailReadSequence) return;
    if (body?.id !== id || !Array.isArray(body.messages)) throw new RequestError('聊天记录暂时无法读取，请刷新。');
    const decreased = Number.isFinite(body.totalMessages) && body.totalMessages < state.totalMessages;
    const changed = initial || decreased || body.revision !== state.selected.revision;
    const currentIds = new Set(body.messages.map(item => item.id));
    const removedIds = new Set(body.removedMessageIds || []);
    state.messages = initial || decreased ? body.messages : state.messages.filter(item => !removedIds.has(item.id) && !currentIds.has(item.id)).concat(body.messages);
    state.snapshots.delete(id); state.snapshots.set(id, body);
    while (state.snapshots.size > 8) state.snapshots.delete(state.snapshots.keys().next().value);
    const previousCursor = state.olderCursor;
    state.olderCursor = initial || decreased ? body.olderCursor : previousCursor;
    if (!initial && previousCursor !== null && previousCursor !== undefined && body.olderCursor !== null && body.olderCursor !== undefined) {
      state.olderCursor = Math.min(Number(previousCursor), Number(body.olderCursor));
    }
    state.totalMessages = body.totalMessages;
    state.selected = { ...state.selected, ...body };
    state.controlFresh = true;
    state.readFailures = 0; state.readPaused = false;
    state.readNotice = null; state.queueReadErrors.delete(id);
    reconcileQueue(state.selected);
    if (body.notice) showNotice(body.notice);
    else renderNotice();
    const row = state.threads.find(thread => thread.id === id);
    if (row) Object.assign(row, { title: body.title, canControl: body.canControl, status: body.status });
    renderControls();
    if (changed) { renderMessages({ bottom }); if (!bottom) ui['new-messages'].hidden = false; }
    renderList();
    ui['login-panel'].hidden = true;
    setConnection('已连接电脑', 'connected');
    } catch (error) {
      if (selection !== state.selection || readSequence !== state.detailReadSequence) return;
      state.controlFresh = false; renderControls();
      state.readFailures = Math.min(5, state.readFailures + 1); state.readPaused = !error.retryable;
      if (error && typeof error === 'object') error.recordReadFailure = true;
      throw error;
    }
  }
  function schedulePoll() {
    clearTimeout(state.timer);
    if (document.hidden || !state.selected || state.readPaused || !ui['login-panel'].hidden) return;
    state.timer = setTimeout(async () => {
      if (document.hidden || state.polling || !state.selected) return schedulePoll();
      const generation = state.pollGeneration;
      state.polling = true;
      state.lastPollAt = Date.now();
      try { await refreshSelected({ incremental: true }); } catch (error) { handleError(error); }
      finally { if (generation === state.pollGeneration) { state.polling = false; schedulePoll(); } }
    }, state.readFailures ? Math.min(20000, Math.round(2000 * 2 ** (state.readFailures - 1) * (1 + Math.random() * 0.2))) : state.capabilities.includes('thread-sync-v1') ? 1500 : 5000);
  }
  async function selectThread(thread) {
    workbench?.selected(thread.id);
    state.pollGeneration++; state.polling = false;
    if (state.selected) saveDraft(state.selected.id, ui.message.value);
    closeModelSettings();
    cancelQueueEditor(); state.queueRows.clear();
    state.selection++;
    state.controlFresh = false; state.readNotice = null;
    state.readFailures = 0; state.readPaused = false;
    state.activityOpen.clear();
    state.selected = thread;
    state.messages = [];
    state.olderCursor = null;
    state.totalMessages = 0;
    state.loadingOlder = false;
    ui.message.value = state.drafts.get(thread.id) || '';
    ui.app.dataset.view = 'detail';
    ui['empty-detail'].hidden = true;
    ui.conversation.hidden = false;
    ui['new-messages'].hidden = true;
    showNotice(state.uncertain.has(thread.id) ? '上次请求结果尚未确认。请检查最新记录，不要重复提交。' : '');
    renderList(); renderControls(); renderMessages();
    try { await refreshSelected({ initial: true }); } catch (error) { handleError(error); }
    schedulePoll();
  }
  async function loadOlder() {
    if (!state.selected || state.loadingOlder || state.olderCursor === null || state.olderCursor === undefined) return;
    const selection = state.selection;
    const id = state.selected.id;
    state.loadingOlder = true;
    ui.older.disabled = true;
    ui.older.textContent = '正在读取…';
    try {
      const body = await api(`/threads/${encodeURIComponent(id)}?before=${encodeURIComponent(state.olderCursor)}`);
      if (selection !== state.selection || body.id !== id) return;
      if (!Array.isArray(body.messages)) throw new RequestError('更早的记录暂时无法读取。');
      state.messages = mergeMessages(body.messages, state.messages);
      state.olderCursor = body.olderCursor;
      renderMessages({ prepend: true });
    } catch (error) { if (selection === state.selection) handleError(error, true); }
    finally { if (selection === state.selection) { state.loadingOlder = false; ui.older.disabled = false; ui.older.textContent = '查看更早的记录'; } }
  }
  function requestId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
    return [...bytes].map((b, i) => `${[4, 6, 8, 10].includes(i) ? '-' : ''}${b.toString(16).padStart(2, '0')}`).join('');
  }
  async function writeAction(kind) {
    const thread = state.selected;
    const text = ui.message.value.trim();
    if (!thread || !state.controlFresh || state.busy || state.uncertain.has(thread.id) || (kind === 'messages' && (ui.send.disabled || !text))) return;
    const id = thread.id;
    const selection = state.selection;
    const originalDraft = ui.message.value;
    const draftVersion = state.draftVersions.get(id) || 0;
    const payload = kind === 'messages' ? { text, requestId: requestId(), mode: 'start', controlToken: thread.controlToken }
      : { requestId: requestId() };
    state.busy = true;
    showNotice(''); renderControls();
    try {
      const result = kind === 'messages' ? await actionApi(id, kind, payload) : await api(`/threads/${encodeURIComponent(id)}/${kind}`, payload);
      if (kind === 'messages' && result.accepted !== true) throw new RequestError('电脑尚未确认收到消息，请刷新记录确认。', 0, true);
      state.uncertain.delete(id);
      if (kind === 'messages') {
        if ((state.draftVersions.get(id) || 0) === draftVersion && (state.drafts.get(id) || '') === originalDraft) {
          saveDraft(id, ''); flushDrafts();
          if (selection === state.selection && ui.message.value === originalDraft) ui.message.value = '';
        }
      }
      if (selection === state.selection) {
        showNotice(kind === 'open' ? '已请求电脑打开此会话。连接就绪后即可继续发送。' : '电脑已接收，正在等待最新进度。');
        try { await refreshSelected(); } catch (error) { handleError(error); }
      }
    } catch (error) {
      if (error.uncertain) state.uncertain.set(id, { requestId: payload.requestId, kind, text });
      if (selection === state.selection) handleError(error);
    } finally { state.busy = false; renderControls(); schedulePoll(); }
  }
  function changeRange(archived) {
    state.archived = archived;
    state.threads = [];
    ui['tab-current'].classList.toggle('selected', !archived);
    ui['tab-archived'].classList.toggle('selected', archived);
    ui['tab-current'].setAttribute('aria-pressed', String(!archived));
    ui['tab-archived'].setAttribute('aria-pressed', String(archived));
    renderList();
    void loadThreads();
  }
  ui['tab-current'].addEventListener('click', () => changeRange(false));
  ui['tab-archived'].addEventListener('click', () => changeRange(true));
  ui['refresh-list'].addEventListener('click', async () => {
    await loadThreads();
    if (state.selected) { try { await refreshSelected(); } catch (error) { handleError(error); } }
    schedulePoll();
  });
  ui.back.addEventListener('click', () => { closeModelSettings(); ui.app.dataset.view = 'list'; });
  ui.older.addEventListener('click', () => void loadOlder());
  ui.message.addEventListener('input', () => { if (state.selected) saveDraft(state.selected.id, ui.message.value); renderControls(); });
  ui.composer.addEventListener('submit', event => { event.preventDefault(); void writeAction('messages'); });
  ui.message.addEventListener('keydown', event => { if (!event.isComposing && event.keyCode !== 229 && event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void writeAction('messages'); } });
  ui['stop-turn']?.addEventListener('click', async () => {
    const thread = state.selected, selection = state.selection;
    if (!thread?.canInterrupt || thread.archived || !thread.interruptToken || state.busy || !state.controlFresh) return;
    state.busy = true;
    renderControls();
    try {
      await actionApi(thread.id, 'interrupt', { requestId: requestId(), interruptToken: thread.interruptToken });
      if (selection === state.selection) showNotice('已提交停止请求。');
    } catch (error) {
      if (selection === state.selection) showNotice(errorText(error));
    } finally {
      if (selection === state.selection) {
        try { await refreshSelected(); } catch (error) { handleError(error, true); }
      }
      state.busy = false; renderControls(); schedulePoll();
    }
  });
  async function newLocal(mode) {
    const selected = state.selected;
    if (!selected || selected.archived || state.busy || !state.controlFresh || !state.capabilities.includes('local-threads-v1')) return;
    const selection = state.selection;
    state.busy = true;
    renderControls();
    try {
      const { thread } = await api('/threads/' + encodeURIComponent(selected.id) + '/branch', { requestId: requestId(), mode });
      if (!thread?.id || thread.id === selected.id) throw new RequestError('新建结果未确认，请刷新列表。');
      if (selection !== state.selection) return;
      state.threads = [thread, ...state.threads.filter(row => row.id !== thread.id)];
      await selectThread(thread);
    } catch (error) {
      if (selection === state.selection) showNotice(errorText(error) + ' 请先刷新列表核对，避免重复创建。');
    } finally { state.busy = false; renderControls(); }
  }
  ui['local-fork']?.addEventListener('click', () => void newLocal('fork'));
  ui['local-new']?.addEventListener('click', () => void newLocal('new'));
  ui['open-thread'].addEventListener('click', () => void writeAction('open'));
  ui['composer-plus'].addEventListener('click', () => {
    if (ui['composer-plus'].disabled) return;
    ui['composer-menu'].hidden = !ui['composer-menu'].hidden;
    ui['composer-plus'].setAttribute('aria-expanded', String(!ui['composer-menu'].hidden));
  });
  ui['model-settings'].addEventListener('click', () => void openModelSettings());
  ui['model-close'].addEventListener('click', () => { if (!state.modelSaving) closeModelSettings(); });
  ui['model-refresh'].addEventListener('click', () => void loadModelSettings());
  ui['model-apply'].addEventListener('click', () => void applyModelSettings());
  ui['model-dialog'].addEventListener('cancel', event => { event.preventDefault(); if (!state.modelSaving) closeModelSettings(); });
  ui['queue-editor'].addEventListener('submit', event => {
    event.preventDefault(); const editor = state.queueEditor;
    const item = queueState()?.messages.find(value => value.id === editor?.id && value.revision === editor.revision);
    if (item) void queueAction('edit', item);
  });
  ui['queue-edit-text'].addEventListener('input', updateQueueEditor);
  ui['queue-edit-cancel'].addEventListener('click', () => { if (!state.busy) { cancelQueueEditor(); renderQueue(); } });
  ui['queue-resume'].addEventListener('click', () => void queueAction('resume'));
  ui['queue-refresh'].addEventListener('click', async () => {
    if (state.busy || state.queueRefreshing) return;
    const selection = state.selection; state.queueRefreshing = true; renderQueue();
    try { await refreshSelected(); }
    catch (error) { if (selection === state.selection) state.queueReadErrors.set(state.selected.id, errorText(error)); }
    finally { state.queueRefreshing = false; renderQueue(); }
  });
  ui['new-messages'].addEventListener('click', scrollToEnd);
  ui.history.addEventListener('scroll', () => { if (nearBottom()) ui['new-messages'].hidden = true; }, { passive: true });
  ui['retry-login'].addEventListener('click', async () => {
    state.jwt = null; state.expiresAt = 0;
    ui['login-panel'].hidden = true;
    await loadThreads();
    if (state.selected) { try { await refreshSelected(); } catch (error) { handleError(error); } }
    schedulePoll();
  });
  function wakeConnection() {
    if (document.hidden || state.busy) return;
    state.readPaused = false; state.readFailures = 0; state.detailReadSequence++; state.pollGeneration++; state.polling = false;
    schedulePoll();
    if (state.selected) refreshSelected().catch(error => handleError(error)).finally(schedulePoll);
    else void loadThreads();
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) { clearTimeout(state.timer); flushDrafts(); state.detailReadSequence++; state.pollGeneration++; state.polling = false; state.controlFresh = false; renderControls(); } else wakeConnection(); });
  window.addEventListener('online', wakeConnection);
  ui['image-close'].addEventListener('click', () => ui['image-viewer'].close());
  ui['image-viewer'].addEventListener('close', () => ui['image-full'].removeAttribute('src'));
  ui['image-zoom'].addEventListener('click', () => {
    const zoomed = ui['image-stage'].className === 'image-stage zoomed';
    ui['image-stage'].className = zoomed ? 'image-stage' : 'image-stage zoomed';
    ui['image-zoom'].textContent = zoomed ? '放大' : '适应屏幕';
  });
  window.addEventListener('pagehide', () => {
    if (state.selected) saveDraft(state.selected.id, ui.message.value); flushDrafts();
    clearTimeout(state.timer); state.imageCache.clear(); ui['image-viewer'].close(); ui['image-full'].removeAttribute('src'); closeModelSettings();
  });
  if (window.CodexWorkbench) workbench = window.CodexWorkbench.mount({ api, selectThread, getSelected: () => state.selected,
    filterThreads: (query, filter) => { listQuery = query; listFilter = filter; renderList(); } });
  void loadThreads();
})();
