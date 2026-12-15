(function () {
  'use strict';
  if (window !== window.top) return;

  // 在 DocumentCreated 顶层第一时间固化原生内建函数，防止同源第三方脚本后续篡改原型链
  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  const jsonParse = JSON.parse;
  const jsonStringify = JSON.stringify;
  const objectAssign = Object.assign;
  const nativeBtoa = typeof window.btoa === 'function' ? window.btoa.bind(window) : null;
  const NativeUint8Array = window.Uint8Array;
  const fromCharCode = String.fromCharCode;
  const getComputedStyleFn = window.getComputedStyle.bind(window);

  const BOOT = __STE_BOOT_CONFIG__;
  if (!BOOT || typeof BOOT !== 'object' || !nativeFetch || !nativeBtoa) return;
  if (window.location.origin !== BOOT.allowedOrigin) return;

  const expectedBasePath = typeof BOOT.basePath === 'string' ? BOOT.basePath : '';
  function matchesAllowedScope() {
    if (window.location.origin !== BOOT.allowedOrigin) return false;
    if (!expectedBasePath || expectedBasePath === '/') return true;
    const path = window.location.pathname || '/';
    return path === expectedBasePath || path.indexOf(expectedBasePath + '/') === 0;
  }
  if (!matchesAllowedScope()) return;

  const wv = window.chrome && window.chrome.webview;
  if (!wv || typeof wv.postMessage !== 'function' || typeof wv.addEventListener !== 'function') return;
  const postToHost = wv.postMessage.bind(wv);

  const MAX_HTTP_BYTES = 64 * 1024 * 1024;
  let locale = BOOT.locale === 'en' ? 'en' : 'zh-CN';
  let keepAlive = BOOT.keepAlive !== false;
  let expanded = false;
  let keepAliveTimer = null;
  let uiPollTimer = null;

  const COPY = {
    'zh-CN': {
      badge: '拾忆',
      title: '拾忆 · 云酒馆伴侣',
      ready: '已就绪',
      loading: '等待酒馆加载…',
      generating: '生成回复中…',
      pullChat: '收进拾忆（当前对话）',
      pullChar: '收录当前角色与世界书',
      rescue: '抢救内存对话到本地库',
      keepAlive: '防容器休眠保活',
      collapse: '收起',
      sent: '正在通知拾忆主窗口收录…',
      autoLoggingIn: '正在使用已保存的账密自动登录…',
      autoLoginFailed: '自动登录未通过，请检查账密或手动登录',
      noChar: '请先在酒馆里选定一个角色',
      noChat: '当前还没有打开的单人对话',
      groupUnsupported: '当前打开的是群聊，暂仅支持将单人角色对话收进拾忆',
      charNotFound: '在云酒馆里没有找到这张角色卡，请确认角色未被删除或改名',
      oversized: '云酒馆返回的数据超过 64 MB 安全上限，请先在酒馆侧拆分后再拉取',
    },
    en: {
      badge: 'STE',
      title: 'ST Explorer · Companion',
      ready: 'Connected',
      loading: 'Waiting for Tavern…',
      generating: 'Generating…',
      pullChat: 'Pull current chat to STE',
      pullChar: 'Import current character',
      rescue: 'Rescue in-memory chat',
      keepAlive: 'Keep cloud container awake',
      collapse: 'Hide',
      sent: 'Sending to ST Explorer…',
      autoLoggingIn: 'Signing in with saved credentials…',
      autoLoginFailed: 'Auto sign-in failed — check credentials or sign in manually',
      noChar: 'Select a character in Tavern first',
      noChat: 'No active character chat open',
      groupUnsupported: 'Group chats are not supported yet — switch to a solo chat first',
      charNotFound: 'Character was not found in Cloud SillyTavern',
      oversized: 'Cloud response exceeds the 64 MB safety limit — split the chat in SillyTavern first',
    },
  };

  function text(key) {
    const dict = COPY[locale] || COPY['zh-CN'];
    return dict[key] || key;
  }

  function sendReply(id, ok, result, error) {
    if (!matchesAllowedScope()) return;
    postToHost(jsonStringify({
      token: BOOT.replyToken,
      kind: 'reply',
      id,
      ok: Boolean(ok),
      result: result === undefined ? null : result,
      error: error ? String(error) : null,
    }));
  }

  function sendCapsuleEvent(action, extra) {
    if (!matchesAllowedScope()) return;
    postToHost(jsonStringify(objectAssign({
      token: BOOT.replyToken,
      kind: 'capsule',
      action,
    }, extra || {})));
  }

  function getCtx() {
    try {
      if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
        return window.SillyTavern.getContext();
      }
    } catch (_) {
      // SillyTavern 尚未完成初始化时安全降级
    }
    return null;
  }

  function isGeneratingNow(ctx) {
    if (!ctx) return false;
    if (ctx.streamingProcessor) return true;
    const stopEl = document.getElementById('mes_stop');
    if (stopEl) {
      const style = getComputedStyleFn(stopEl);
      if (style.display !== 'none' && style.visibility !== 'hidden') return true;
    }
    return false;
  }

  function hasUnsentDraftInDom() {
    const sendBox = document.getElementById('send_textarea');
    if (sendBox && typeof sendBox.value === 'string' && sendBox.value.trim().length > 0) {
      return true;
    }
    const editBox = document.querySelector('.edit_textarea');
    if (editBox) return true;
    return false;
  }

  function parseActiveSingleCharIndex(ctx) {
    if (!ctx || ctx.groupId) return -1;
    const raw = ctx.characterId;
    if (raw === undefined || raw === null) return -1;
    const str = String(raw).trim();
    if (!str) return -1;
    const num = Number(str);
    return Number.isInteger(num) && num >= 0 ? num : -1;
  }

  function inspectStatus() {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.characters)) {
      return {
        ready: false,
        generating: false,
        isGroupChat: false,
        currentAvatar: null,
        currentCharacterName: null,
        currentChat: null,
        currentFloors: 0,
      };
    }
    const isGroup = Boolean(ctx.groupId);
    const chid = parseActiveSingleCharIndex(ctx);
    const currentChar = chid >= 0 ? ctx.characters[chid] : null;
    const currentChat = !isGroup && currentChar && typeof currentChar.chat === 'string' && currentChar.chat.trim()
      ? currentChar.chat.trim()
      : (typeof ctx.chatId === 'string' && !isGroup && currentChar ? ctx.chatId.trim() : null);
    return {
      ready: true,
      generating: isGeneratingNow(ctx),
      isGroupChat: isGroup,
      currentAvatar: !isGroup && currentChar && typeof currentChar.avatar === 'string' ? currentChar.avatar : null,
      currentCharacterName: !isGroup && currentChar && typeof currentChar.name === 'string' ? currentChar.name : null,
      currentChat: currentChat || null,
      currentFloors: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
    };
  }

  function resolveApiUrl(relPath) {
    const base = String(BOOT.baseUrl || window.location.origin).replace(/\/+$/, '');
    const cleanPath = String(relPath || '').startsWith('/') ? String(relPath) : '/' + String(relPath || '');
    return base + cleanPath;
  }

  async function ensureRequestHeaders(extraHeaders) {
    const ctx = getCtx();
    let baseHeaders = { 'Content-Type': 'application/json' };
    if (ctx && typeof ctx.getRequestHeaders === 'function') {
      try {
        baseHeaders = objectAssign({}, baseHeaders, ctx.getRequestHeaders());
      } catch (_) {
        // 回退手动拉取 csrf-token
      }
    }
    if (!baseHeaders['X-CSRF-Token'] && !baseHeaders['x-csrf-token']) {
      const csrfRes = await nativeFetch(resolveApiUrl('/csrf-token'), { method: 'GET', credentials: 'include', cache: 'no-store' });
      if (csrfRes.ok) {
        const csrfJson = await csrfRes.json();
        if (csrfJson && typeof csrfJson.token === 'string') {
          baseHeaders['X-CSRF-Token'] = csrfJson.token;
        }
      }
    }
    return objectAssign(baseHeaders, extraHeaders || {});
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new NativeUint8Array(buffer);
    if (bytes.byteLength > MAX_HTTP_BYTES) {
      throw new Error(text('oversized'));
    }
    const chunk = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return nativeBtoa(binary);
  }

  async function readBoundedBytes(res) {
    const declared = Number(res.headers.get('content-length') || '0');
    if (Number.isFinite(declared) && declared > MAX_HTTP_BYTES) {
      throw new Error(text('oversized'));
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const val = step.value;
        if (val) {
          total += val.byteLength;
          if (total > MAX_HTTP_BYTES) {
            try { await reader.cancel(); } catch (_) { /* ignore */ }
            throw new Error(text('oversized'));
          }
          chunks.push(val);
        }
      }
      const merged = new NativeUint8Array(total);
      let offset = 0;
      for (let i = 0; i < chunks.length; i++) {
        merged.set(chunks[i], offset);
        offset += chunks[i].byteLength;
      }
      return merged;
    }
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_HTTP_BYTES) {
      throw new Error(text('oversized'));
    }
    return new NativeUint8Array(buf);
  }

  async function executeSameOriginHttp(req) {
    const method = req.method === 'GET' ? 'GET' : 'POST';
    const headers = method === 'GET'
      ? objectAssign({}, req.headers || {})
      : await ensureRequestHeaders(req.headers);
    const init = {
      method,
      credentials: 'include',
      cache: 'no-store',
      headers,
    };
    if (method === 'POST' && req.body !== undefined) {
      init.body = typeof req.body === 'string' ? req.body : jsonStringify(req.body);
    }
    const res = await nativeFetch(resolveApiUrl(req.path), init);
    const respHeaders = {};
    res.headers.forEach(function (value, key) { respHeaders[key] = value; });

    const bytes = await readBoundedBytes(res);
    if (req.responseType === 'base64') {
      if (!res.ok) {
        const errText = new TextDecoder('utf-8').decode(bytes);
        return { status: res.status, headers: respHeaders, data: '', text: errText };
      }
      return { status: res.status, headers: respHeaders, data: arrayBufferToBase64(bytes.buffer) };
    }
    const rawText = new TextDecoder('utf-8').decode(bytes);
    if (req.responseType === 'text') {
      return { status: res.status, headers: respHeaders, data: rawText, text: rawText };
    }
    let parsed = rawText;
    try {
      parsed = rawText ? jsonParse(rawText) : null;
    } catch (_) {
      parsed = rawText;
    }
    return { status: res.status, headers: respHeaders, data: parsed, text: rawText };
  }

  function stripJsonl(name) {
    return String(name || '').replace(/\.jsonl$/i, '');
  }

  async function reloadActiveIfMatched(payload) {
    const initialCtx = getCtx();
    if (!initialCtx || isGeneratingNow(initialCtx)) return { reloaded: false, reason: 'busy-or-unready' };
    if (hasUnsentDraftInDom()) return { reloaded: false, reason: 'has-unsent-draft' };

    const targetAvatar = payload && typeof payload.avatar === 'string' ? payload.avatar : null;
    const targetChat = payload && typeof payload.chatFile === 'string' ? stripJsonl(payload.chatFile) : null;

    if (payload && payload.refreshCharacters && typeof initialCtx.getCharacters === 'function') {
      await initialCtx.getCharacters();
    }

    const ctx = getCtx();
    if (!ctx || isGeneratingNow(ctx)) return { reloaded: false, reason: 'busy-or-unready' };
    if (hasUnsentDraftInDom()) return { reloaded: false, reason: 'has-unsent-draft' };
    const status = inspectStatus();
    if (!status.currentAvatar) {
      return { reloaded: false, reason: 'no-active-character' };
    }
    if (targetAvatar && status.currentAvatar.toLowerCase() !== targetAvatar.toLowerCase()) {
      return { reloaded: false, reason: 'different-character' };
    }
    if (targetChat && (!status.currentChat || stripJsonl(status.currentChat).toLowerCase() !== targetChat.toLowerCase())) {
      return { reloaded: false, reason: 'different-chat' };
    }
    if (typeof ctx.reloadCurrentChat === 'function' && status.currentChat) {
      await ctx.reloadCurrentChat();
      return { reloaded: true };
    }
    return { reloaded: false, reason: 'no-active-chat' };
  }

  async function refreshCompanionAssets(payload) {
    const ctx = getCtx();
    if (!ctx || isGeneratingNow(ctx)) return { refreshed: false, reason: 'busy-or-unready' };
    const kind = payload && payload.kind;
    try {
      if (kind === 'worldbook' && typeof ctx.updateWorldInfoList === 'function') {
        await ctx.updateWorldInfoList();
        return { refreshed: true };
      }
      if (typeof ctx.reloadCurrentChat === 'function' && !hasUnsentDraftInDom() && inspectStatus().currentChat) {
        await ctx.reloadCurrentChat();
        return { refreshed: true };
      }
    } catch (_) {
      return { refreshed: false, reason: 'refresh-failed' };
    }
    return { refreshed: false, reason: 'manual-refresh-recommended' };
  }

  async function openTargetInTavern(payload) {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.characters)) {
      throw new Error(text('loading'));
    }
    if (isGeneratingNow(ctx)) {
      throw new Error(text('generating'));
    }
    const targetAvatar = String((payload && payload.avatar) || '').trim();
    const targetChat = payload && typeof payload.chatFile === 'string' ? stripJsonl(payload.chatFile.trim()) : '';
    if (!targetAvatar) return { opened: false };

    let idx = ctx.characters.findIndex(function (c) {
      return c && String(c.avatar || '').toLowerCase() === targetAvatar.toLowerCase();
    });
    if (idx < 0 && typeof ctx.getCharacters === 'function') {
      await ctx.getCharacters();
      const refreshed = getCtx();
      if (refreshed && Array.isArray(refreshed.characters)) {
        idx = refreshed.characters.findIndex(function (c) {
          return c && String(c.avatar || '').toLowerCase() === targetAvatar.toLowerCase();
        });
      }
    }
    if (idx < 0) {
      throw new Error(text('charNotFound'));
    }
    const liveCtx = getCtx() || ctx;
    const activeSingleIdx = parseActiveSingleCharIndex(liveCtx);
    if (activeSingleIdx !== idx && typeof liveCtx.selectCharacterById === 'function') {
      await liveCtx.selectCharacterById(String(idx));
    }
    const afterSelect = getCtx() || liveCtx;
    if (targetChat && typeof afterSelect.openCharacterChat === 'function') {
      const activeChat = stripJsonl(afterSelect.chatId || '');
      if (activeChat.toLowerCase() !== targetChat.toLowerCase()) {
        await afterSelect.openCharacterChat(targetChat);
      } else if (typeof afterSelect.reloadCurrentChat === 'function' && !hasUnsentDraftInDom()) {
        await afterSelect.reloadCurrentChat();
      }
    }
    return { opened: true };
  }

  function serializeInMemoryChat() {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) return null;
    const header = {
      user_name: ctx.name1 || 'User',
      character_name: ctx.name2 || 'Character',
      chat_metadata: ctx.chatMetadata && typeof ctx.chatMetadata === 'object' ? ctx.chatMetadata : {},
    };
    const lines = [jsonStringify(header)];
    let approxBytes = lines[0].length;
    for (let i = 0; i < ctx.chat.length; i++) {
      const line = jsonStringify(ctx.chat[i]);
      approxBytes += line.length + 1;
      if (approxBytes > MAX_HTTP_BYTES) {
        throw new Error(text('oversized'));
      }
      lines.push(line);
    }
    return lines.join('\n');
  }

  function refreshKeepAliveTimer() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (!keepAlive) return;
    keepAliveTimer = setInterval(function () {
      if (!matchesAllowedScope()) return;
      nativeFetch(resolveApiUrl('/api/ping'), {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
        .then(function (r) {
          if (r.status === 403) {
            return nativeFetch(resolveApiUrl('/csrf-token'), { method: 'GET', credentials: 'include', cache: 'no-store' });
          }
        })
        .catch(function () { /* 断网时由下次心跳或显式操作重试 */ });
    }, 180000);
  }

  function isLoginPageDom() {
    if (document.body && document.body.classList && document.body.classList.contains('login')) return true;
    if (document.getElementById('loginButton') && document.getElementById('userPassword')) return true;
    return /\/login(?:\.html)?$/i.test(window.location.pathname || '');
  }

  let autoLoginRequested = false;
  function maybeRequestAutoLogin() {
    if (autoLoginRequested || !matchesAllowedScope() || !isLoginPageDom()) return;
    autoLoginRequested = true;
    postToHost(jsonStringify({
      token: BOOT.replyToken,
      kind: 'login-ready',
    }));
  }

  async function performAutoLogin(payload) {
    const handle = payload && typeof payload.handle === 'string' ? payload.handle.trim() : '';
    const password = payload && typeof payload.password === 'string' ? payload.password : '';
    if (!handle || !password) return { ok: false, reason: 'missing-credentials' };
    try {
      flashNotice(text('autoLoggingIn'), 'working', 0);
      const csrfRes = await nativeFetch(resolveApiUrl('/csrf-token'), {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
      });
      if (!csrfRes.ok) {
        flashNotice(text('autoLoginFailed'), 'error', 6500);
        return { ok: false, reason: 'csrf-failed' };
      }
      const csrfJson = await csrfRes.json();
      const token = csrfJson && typeof csrfJson.token === 'string' ? csrfJson.token : '';
      const loginRes = await nativeFetch(resolveApiUrl('/api/users/login'), {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: objectAssign(
          { 'Content-Type': 'application/json' },
          token ? { 'X-CSRF-Token': token } : {}
        ),
        body: jsonStringify({ handle, password }),
      });
      if (loginRes.ok) {
        const home = String(BOOT.baseUrl || window.location.origin).replace(/\/+$/, '') + '/';
        window.location.replace(home);
        return { ok: true };
      }
      const handleInput = document.getElementById('userHandle');
      if (handleInput && 'value' in handleInput && !handleInput.value) {
        handleInput.value = handle;
      }
      flashNotice(text('autoLoginFailed'), 'error', 6500);
      return { ok: false, status: loginRes.status };
    } catch (_) {
      flashNotice(text('autoLoginFailed'), 'error', 6500);
      return { ok: false, reason: 'network-error' };
    }
  }

  wv.addEventListener('message', function (event) {
    if (!matchesAllowedScope()) return;
    let msg = event.data;
    if (typeof msg === 'string') {
      try { msg = jsonParse(msg); } catch (_) { return; }
    }
    if (!msg || typeof msg !== 'object' || msg.hostToken !== BOOT.hostToken) return;
    event.stopImmediatePropagation();

    const id = msg.id;
    const action = msg.action;
    const payload = msg.payload || {};

    Promise.resolve().then(async function () {
      if (action === 'status') return inspectStatus();
      if (action === 'http') return executeSameOriginHttp(payload);
      if (action === 'reload-active') return reloadActiveIfMatched(payload);
      if (action === 'refresh-assets') return refreshCompanionAssets(payload);
      if (action === 'open-target') return openTargetInTavern(payload);
      if (action === 'auto-login') return performAutoLogin(payload);
      if (action === 'notify-capsule') {
        const statusKind = payload && typeof payload.status === 'string' ? payload.status : 'info';
        const message = payload && typeof payload.message === 'string' ? payload.message : '';
        if (message) {
          expanded = true;
          renderCapsule();
          flashNotice(message, statusKind, statusKind === 'working' ? 0 : 6500);
        }
        return { ok: true };
      }
      if (action === 'set-prefs') {
        if (typeof payload.keepAlive === 'boolean') {
          keepAlive = payload.keepAlive;
          refreshKeepAliveTimer();
        }
        if (payload.locale === 'en' || payload.locale === 'zh-CN') {
          locale = payload.locale;
        }
        renderCapsule();
        return { ok: true };
      }
      throw new Error('Unknown companion action: ' + String(action));
    }).then(
      function (res) { if (id) sendReply(id, true, res, null); },
      function (err) { if (id) sendReply(id, false, null, err && err.message ? err.message : String(err)); }
    );
  });

  // ---- 拾忆悬浮小胶囊（Closed Shadow DOM，与酒馆页面样式完全隔离） ----
  let shadowRefs = null;
  let noticeTimer = null;

  function flashNotice(msg, kind, durationMs) {
    if (!shadowRefs || !shadowRefs.notice) return;
    const el = shadowRefs.notice;
    el.textContent = msg;
    el.className = 'notice' + (kind === 'success' ? ' ok' : kind === 'error' ? ' err' : '');
    el.style.display = 'block';
    if (noticeTimer) clearTimeout(noticeTimer);
    const ms = typeof durationMs === 'number' ? durationMs : 3200;
    if (ms > 0) {
      noticeTimer = setTimeout(function () {
        if (shadowRefs && shadowRefs.notice) shadowRefs.notice.style.display = 'none';
      }, ms);
    } else {
      noticeTimer = null;
    }
  }

  let renderCapsule = function () {};

  function mountCapsule() {
    if (shadowRefs || !document.body) return;
    const host = document.createElement('div');
    host.setAttribute('data-ste-companion', '1');
    host.style.cssText = 'position:fixed;right:14px;bottom:74px;z-index:2147483000;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;';
    const shadow = host.attachShadow({ mode: 'closed' });

    const style = document.createElement('style');
    style.textContent = [
      '.pill{display:inline-flex;align-items:center;gap:6px;min-height:36px;padding:0 12px;border-radius:999px;border:1px solid rgba(214,179,120,0.45);background:rgba(28,25,23,0.88);color:#f5ebd6;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,0.32);backdrop-filter:blur(8px);transition:transform .15s ease,border-color .15s ease;}',
      '.pill:hover{transform:translateY(-1px);border-color:rgba(214,179,120,0.85);}',
      '.dot{width:7px;height:7px;border-radius:50%;background:#d6b378;display:inline-block;}',
      '.panel{display:none;flex-direction:column;gap:8px;width:244px;padding:12px;border-radius:12px;border:1px solid rgba(214,179,120,0.38);background:rgba(24,22,20,0.94);color:#f5efe6;box-shadow:0 12px 30px rgba(0,0,0,0.45);backdrop-filter:blur(10px);font-size:12px;}',
      '.hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:6px;border-bottom:1px solid rgba(255,255,255,0.09);}',
      '.ttl{font-weight:600;color:#ebd5ab;font-size:12px;}',
      '.sub{font-size:11px;color:#a8a29e;}',
      '.close{background:transparent;border:none;color:#a8a29e;cursor:pointer;font-size:11px;padding:4px 8px;border-radius:4px;}',
      '.close:hover{background:rgba(255,255,255,0.08);color:#fff;}',
      '.act{width:100%;text-align:left;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,0.1);background:rgba(255,255,255,0.05);color:#f5efe6;font-size:12px;cursor:pointer;transition:background .15s ease,border-color .15s ease;}',
      '.act:hover{background:rgba(214,179,120,0.16);border-color:rgba(214,179,120,0.5);}',
      '.row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-top:4px;color:#d6d3d1;font-size:11px;}',
      '.notice{display:none;padding:6px 8px;border-radius:6px;background:rgba(214,179,120,0.18);color:#f3dfc1;font-size:11px;line-height:1.35;word-break:break-word;}',
      '.notice.ok{background:rgba(52,168,83,0.22);color:#c7f0d2;}',
      '.notice.err{background:rgba(220,38,38,0.25);color:#fecaca;}',
    ].join('');

    const pillBtn = document.createElement('button');
    pillBtn.type = 'button';
    pillBtn.className = 'pill';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const pillLabel = document.createElement('span');
    pillBtn.appendChild(dot);
    pillBtn.appendChild(pillLabel);

    const panel = document.createElement('div');
    panel.className = 'panel';

    const hdr = document.createElement('div');
    hdr.className = 'hdr';
    const hdrLeft = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'ttl';
    const status = document.createElement('div');
    status.className = 'sub';
    hdrLeft.appendChild(title);
    hdrLeft.appendChild(status);
    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'close';
    hdr.appendChild(hdrLeft);
    hdr.appendChild(collapseBtn);

    const pullChatBtn = document.createElement('button');
    pullChatBtn.type = 'button';
    pullChatBtn.className = 'act';

    const pullCharBtn = document.createElement('button');
    pullCharBtn.type = 'button';
    pullCharBtn.className = 'act';

    const rescueBtn = document.createElement('button');
    rescueBtn.type = 'button';
    rescueBtn.className = 'act';

    const keepRow = document.createElement('label');
    keepRow.className = 'row';
    const keepAliveLabel = document.createElement('span');
    const keepAliveCheck = document.createElement('input');
    keepAliveCheck.type = 'checkbox';
    keepRow.appendChild(keepAliveLabel);
    keepRow.appendChild(keepAliveCheck);

    const notice = document.createElement('div');
    notice.className = 'notice';

    panel.appendChild(hdr);
    panel.appendChild(pullChatBtn);
    panel.appendChild(pullCharBtn);
    panel.appendChild(rescueBtn);
    panel.appendChild(keepRow);
    panel.appendChild(notice);

    shadow.appendChild(style);
    shadow.appendChild(pillBtn);
    shadow.appendChild(panel);
    document.body.appendChild(host);

    shadowRefs = {
      pillBtn,
      panel,
      title,
      status,
      collapseBtn,
      pullChatBtn,
      pullCharBtn,
      rescueBtn,
      keepAliveLabel,
      keepAliveCheck,
      notice,
    };

    pillBtn.addEventListener('click', function (ev) {
      if (!ev.isTrusted) return;
      expanded = true;
      renderCapsule();
    });
    collapseBtn.addEventListener('click', function (ev) {
      if (!ev.isTrusted) return;
      expanded = false;
      renderCapsule();
    });
    keepAliveCheck.addEventListener('change', function (ev) {
      if (!ev.isTrusted) return;
      keepAlive = Boolean(keepAliveCheck.checked);
      refreshKeepAliveTimer();
    });
    pullChatBtn.addEventListener('click', function (ev) {
      if (!ev.isTrusted) return;
      const st = inspectStatus();
      if (st.isGroupChat) {
        flashNotice(text('groupUnsupported'));
        return;
      }
      if (!st.currentAvatar || !st.currentChat) {
        flashNotice(text('noChat'));
        return;
      }
      sendCapsuleEvent('pull-current-chat', {
        avatar: st.currentAvatar,
        characterName: st.currentCharacterName,
        chatFile: st.currentChat,
      });
      flashNotice(text('sent'), 'working', 0);
    });
    pullCharBtn.addEventListener('click', function (ev) {
      if (!ev.isTrusted) return;
      const st = inspectStatus();
      if (st.isGroupChat) {
        flashNotice(text('groupUnsupported'));
        return;
      }
      if (!st.currentAvatar) {
        flashNotice(text('noChar'));
        return;
      }
      sendCapsuleEvent('pull-current-character', {
        avatar: st.currentAvatar,
        characterName: st.currentCharacterName,
        chatFile: st.currentChat,
      });
      flashNotice(text('sent'), 'working', 0);
    });
    rescueBtn.addEventListener('click', function (ev) {
      if (!ev.isTrusted) return;
      const st = inspectStatus();
      if (st.isGroupChat) {
        flashNotice(text('groupUnsupported'));
        return;
      }
      let liveJsonl = null;
      try {
        liveJsonl = serializeInMemoryChat();
      } catch (err) {
        flashNotice(err && err.message ? err.message : text('oversized'), 'error', 6000);
        return;
      }
      if (!liveJsonl) {
        flashNotice(text('noChat'));
        return;
      }
      sendCapsuleEvent('rescue-live-chat', {
        avatar: st.currentAvatar,
        characterName: st.currentCharacterName,
        chatFile: st.currentChat,
        liveJsonl,
      });
      flashNotice(text('sent'), 'working', 0);
    });

    renderCapsule = function () {
      const st = inspectStatus();
      pillLabel.textContent = text('badge');
      title.textContent = text('title');
      status.textContent = st.generating ? text('generating') : (st.ready ? text('ready') : text('loading'));
      pullChatBtn.textContent = text('pullChat');
      pullCharBtn.textContent = text('pullChar');
      rescueBtn.textContent = text('rescue');
      keepAliveLabel.textContent = text('keepAlive');
      keepAliveCheck.checked = keepAlive;
      collapseBtn.textContent = text('collapse');
      panel.style.display = expanded ? 'flex' : 'none';
      pillBtn.style.display = expanded ? 'none' : 'inline-flex';
    };
    renderCapsule();
  }

  function onDomReady() {
    mountCapsule();
    maybeRequestAutoLogin();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onDomReady, { once: true });
  } else {
    onDomReady();
  }

  uiPollTimer = setInterval(function () {
    if (expanded && shadowRefs) {
      renderCapsule();
    }
  }, 1800);

  window.addEventListener('pagehide', function () {
    if (uiPollTimer) {
      clearInterval(uiPollTimer);
      uiPollTimer = null;
    }
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }, { once: true });

  refreshKeepAliveTimer();
})();
