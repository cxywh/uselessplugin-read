// Desktop half of uselessplugin-reading's M2 bridge.
//
// This CommonJS module is loaded by the DSH Desktop main process.  It has no
// top-level `require('electron')` so that it can be exercised in unit tests
// with small fakes.  The caller injects the Electron primitives it owns:
// `app`, `WebContentsView`, `ipcMain`, `session`, `getWindow` and `getHost`.
//
// Trust boundary:
//   * renderer IPC is accepted only from the main frame of the DSH app window;
//   * the Host talks to the loopback RPC server with a random bearer token
//     stored in a 0600 discovery file inside the plugin data directory;
//   * exporting the source's browser cookies is deliberately NOT an RPC
//     operation.  It is available only through the user-visible IPC handler
//     fired by the "已完成登录，导入会话" button.

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PROTOCOL_VERSION = 1;
const IPC = Object.freeze({
  getState: 'dsh-desktop:reading-get-state',
  open: 'dsh-desktop:reading-open',
  close: 'dsh-desktop:reading-close',
  setBounds: 'dsh-desktop:reading-set-bounds',
  control: 'dsh-desktop:reading-control',
  importSession: 'dsh-desktop:reading-import-session',
  event: 'dsh-desktop:reading-event',
});

const MAX_HTTP_BODY = 4 * 1024 * 1024;
const MAX_RESPONSE_CHARS = 1_500_000;
const MAX_COOKIES = 300;
const MAX_COOKIE_VALUE = 8192;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 25_000;
const MAX_DELAY_MS = 5_000;
const MAX_VIEW_SCRIPT_MS = 10_000;
const MAX_EXECUTE_SCRIPT_MS = 12_000;
const BLOCKED_HOSTNAMES = new Set([
  '169.254.169.254',
  'metadata.google.internal',
  'metadata',
  '100.100.100.200',
]);
const FORBIDDEN_HEADERS = new Set([
  'host', 'cookie', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'keep-alive', 'te', 'trailer',
]);

function bridgeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function defaultDataDir() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'plugins-data', 'uselessplugin-reading');
}

function endpointOf(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return { protocol: url.protocol, hostname: url.hostname.toLowerCase(), port, host: `${url.hostname.toLowerCase()}:${port}` };
  } catch {
    return null;
  }
}

function sameEndpoint(a, b) {
  const ea = endpointOf(a);
  const eb = endpointOf(b);
  return Boolean(ea && eb && ea.protocol === eb.protocol && ea.host === eb.host);
}

function validateHttpUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 8192) throw bridgeError('INVALID_URL', '浏览器地址无效');
  let url;
  try { url = new URL(text); } catch { throw bridgeError('INVALID_URL', '浏览器地址无效'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bridgeError('INVALID_URL', '只允许打开 http 或 https 地址');
  if (url.username || url.password) throw bridgeError('INVALID_URL', '不允许打开包含凭据的地址');
  if (!url.hostname) throw bridgeError('INVALID_URL', '浏览器地址缺少主机名');
  return url;
}

/**
 * Validate a navigation target.  DSH's own web app is intentionally off
 * limits, as are cloud metadata endpoints.  The imported source's pages may
 * live on localhost (the test fixture does), so private addresses are allowed.
 */
function validateTargetUrl(raw, hostUrl) {
  const url = validateHttpUrl(raw);
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'dsh-app' || BLOCKED_HOSTNAMES.has(hostname)) throw bridgeError('BLOCKED_ADDRESS', '该地址不允许在内嵌浏览器中打开');
  if (hostUrl && sameEndpoint(url.href, hostUrl)) throw bridgeError('BLOCKED_ADDRESS', '不允许在内嵌浏览器中打开 DSH 自身地址');
  return url;
}

function isAllowedNavigation(raw, hostUrl) {
  try { validateTargetUrl(raw, hostUrl); return true; } catch { return false; }
}

function isAllowedSubresource(raw, hostUrl) {
  let url;
  try { url = new URL(String(raw)); } catch { return false; }
  const protocol = url.protocol;
  if (protocol === 'http:' || protocol === 'https:') {
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'dsh-app' || BLOCKED_HOSTNAMES.has(hostname)) return false;
    if (hostUrl && sameEndpoint(url.href, hostUrl)) return false;
    return true;
  }
  if (protocol === 'ws:' || protocol === 'wss:') {
    if (hostUrl && sameEndpoint(url.href.replace(/^ws/, 'http'), hostUrl)) return false;
    return true;
  }
  if (protocol === 'about:' || protocol === 'blob:' || protocol === 'data:') {
    return !String(raw).toLowerCase().startsWith('blob:dsh-app:');
  }
  return false;
}

function partitionFor(sourceId) {
  const digest = crypto.createHash('sha256').update(String(sourceId)).digest('hex').slice(0, 24);
  return `persist:reading-source-${digest}`;
}

function sanitizeBounds(raw) {
  const n = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.max(0, Math.round(number)) : 0;
  };
  return { x: Math.min(n(raw?.x), 20_000), y: Math.min(n(raw?.y), 20_000), width: Math.min(n(raw?.width), 20_000), height: Math.min(n(raw?.height), 20_000) };
}

function sanitizeTimeout(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_TIMEOUT_MS;
  return Math.max(1_000, Math.min(MAX_TIMEOUT_MS, Math.round(number)));
}

function sanitizeDelay(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(MAX_DELAY_MS, Math.round(number));
}

function sanitizeHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (++count > 40) break;
    const header = String(name).trim();
    if (!header || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(header)) continue;
    if (FORBIDDEN_HEADERS.has(header.toLowerCase())) continue;
    const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
    if (!text || text.length > 4096) continue;
    out[header] = text;
  }
  return out;
}

function snapshotGuard(text) {
  const value = typeof text === 'string' ? text : String(text ?? '');
  if (value.length <= MAX_RESPONSE_CHARS) return value;
  return `${value.slice(0, MAX_RESPONSE_CHARS)}\n<!-- snapshot truncated by uselessplugin-reading -->`;
}

function normalizeElectronCookies(rawList) {
  if (!Array.isArray(rawList)) return [];
  const now = Date.now();
  const out = [];
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name ?? '').trim();
    const value = String(raw.value ?? '');
    const rawDomain = String(raw.domain ?? '').trim().toLowerCase();
    if (!name || !rawDomain) continue;
    if (name.length > 256 || value.length > MAX_COOKIE_VALUE) throw bridgeError('BAD_REQUEST', '登录 Cookie 过大，无法安全导入');
    const expires = Number.isFinite(Number(raw.expirationDate)) && Number(raw.expirationDate) > 0
      ? Math.round(Number(raw.expirationDate) * 1000)
      : null;
    if (expires !== null && expires <= now) continue;
    out.push({
      name,
      value,
      domain: rawDomain.replace(/^\.+/, ''),
      hostOnly: !rawDomain.startsWith('.'),
      path: String(raw.path || '/').startsWith('/') ? String(raw.path || '/') : '/',
      expires,
      secure: Boolean(raw.secure),
      httpOnly: Boolean(raw.httpOnly),
      sameSite: String(raw.sameSite || '').toLowerCase(),
    });
    if (out.length > MAX_COOKIES) throw bridgeError('BAD_REQUEST', `登录 Cookie 数量超过上限（最多 ${MAX_COOKIES} 条）`);
  }
  return out;
}

function headerLinesFor(headers) {
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// AbortSignal.timeout() keeps a libuv uv_async handle that misbehaves when the
// process is torn down mid-request under the node test runner (async.c:76
// assertion). Build the same deadline semantics from an unref'd timer instead:
// it neither keeps the event loop alive nor leaves the async handle dangling.
function deadlineSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(new Error('TIMEOUT')); } catch { /* ignore */ } }, ms);
  if (typeof timer.unref === 'function') timer.unref();
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return controller.signal;
}

function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.(); } catch { /* ignore */ }
      reject(bridgeError('TIMEOUT', '操作超时'));
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} options
 * @param {object} options.app              Electron app (for version / before-quit)
 * @param {Function} options.WebContentsView Electron WebContentsView constructor
 * @param {object} options.ipcMain
 * @param {object} options.session
 * @param {Function} options.getWindow      () => BrowserWindow | null
 * @param {Function} options.getHost        () => ({ url, cookie })
 * @param {string} [options.dataDir]
 */
function createReadingBridge(options = {}) {
  const { app, WebContentsView, ipcMain, session, getWindow, getHost } = options;
  if (typeof WebContentsView !== 'function' || !ipcMain || !session || typeof getWindow !== 'function' || typeof getHost !== 'function') {
    throw new Error('reading bridge requires WebContentsView, ipcMain, session, getWindow and getHost');
  }
  const dataDir = options.dataDir || defaultDataDir();
  const discoveryPath = path.join(dataDir, 'desktop-bridge.json');
  const token = crypto.randomBytes(32).toString('hex');
  const configuredSessions = new WeakSet();
  let server = null;
  let port = 0;
  let active = null;
  let bounds = { x: 0, y: 0, width: 0, height: 0 };
  let disposed = false;
  let currentHostListener = null;

  function readHost() {
    let raw;
    try { raw = getHost(); } catch { raw = null; }
    if (!raw) return null;
    if (typeof raw === 'string') return raw ? { url: raw, cookie: '' } : null;
    if (!raw.url) return null;
    return { url: String(raw.url), cookie: raw.cookie ? String(raw.cookie) : '' };
  }

  function hostUrl() {
    return readHost()?.url || '';
  }

  function currentHost() {
    const host = readHost();
    if (!host) throw bridgeError('BRIDGE_NOT_READY', '桌面桥尚未连接 DSH Host，请稍后重试');
    return host;
  }

  async function callHost(pathname, { method = 'GET', body = undefined } = {}) {
    const host = currentHost();
    const target = new URL(pathname, host.url);
    const headers = { accept: 'application/json', cookie: host.cookie || '' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetch(target, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: deadlineSignal(10_000),
      });
    } catch (error) {
      throw bridgeError('BRIDGE_NOT_READY', `无法连接 DSH 阅读服务：${error?.message || error}`);
    }
    let payload = null;
    try { payload = await response.json(); } catch { /* handled below */ }
    if (!response.ok || !payload || payload.ok === false) {
      const failure = payload?.error || {};
      throw bridgeError(String(failure.code || 'HOST_ERROR'), String(failure.message || `阅读服务返回 ${response.status}`));
    }
    return payload;
  }

  function publicActive() {
    const record = active;
    if (!record) return null;
    let url = record.url || '';
    let title = record.title || record.sourceName || '';
    let canGoBack = false;
    let canGoForward = false;
    let loading = false;
    try {
      url = record.wc.getURL?.() || url;
      title = record.title || record.sourceName || '';
      canGoBack = Boolean(record.wc.navigationHistory?.canGoBack?.() ?? record.wc.canGoBack?.());
      canGoForward = Boolean(record.wc.navigationHistory?.canGoForward?.() ?? record.wc.canGoForward?.());
      loading = Boolean(record.loading);
    } catch { /* destroyed while reading */ }
    return {
      sourceId: record.sourceId,
      sourceName: record.sourceName || record.sourceId,
      title: title || record.sourceName || record.sourceId,
      url,
      loading,
      canGoBack,
      canGoForward,
    };
  }

  function getState() {
    return { ready: port > 0, active: publicActive(), bounds };
  }

  function sendEvent(type, extra = {}) {
    try {
      const win = getWindow();
      const wc = win?.webContents;
      if (!wc || wc.isDestroyed?.()) return;
      wc.send(IPC.event, { type, ...extra, state: getState() });
    } catch { /* renderer is gone */ }
  }

  function isTrustedSender(event) {
    try {
      const win = getWindow();
      if (!win || win.isDestroyed?.()) return false;
      if (!event || event.sender !== win.webContents) return false;
      const frame = event.senderFrame;
      if (frame) {
        let url;
        try { url = new URL(frame.url); } catch { return false; }
        if (url.protocol !== 'dsh-app:' || url.hostname !== 'app') return false;
        if (frame.parent) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function configureSession(ses) {
    if (!ses || configuredSessions.has(ses)) return;
    configuredSessions.add(ses);
    try { ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false)); } catch { /* optional */ }
    try { ses.setPermissionCheckHandler(() => false); } catch { /* optional */ }
    try { ses.setDevicePermissionHandler?.(() => false); } catch { /* optional */ }
    try {
      ses.on?.('will-download', (event) => {
        try { event?.preventDefault?.(); } catch { /* ignore */ }
      });
    } catch { /* optional */ }
    try {
      ses.webRequest?.onBeforeRequest?.((details, callback) => {
        callback({ cancel: !isAllowedSubresource(details?.url, hostUrl()) });
      });
    } catch { /* optional */ }
  }

  function attachViewEvents(record) {
    const wc = record.wc;
    const guard = (event, maybeUrl) => {
      const target = typeof maybeUrl === 'string' ? maybeUrl : event?.url;
      if (!isAllowedNavigation(target, hostUrl())) {
        try { event?.preventDefault?.(); } catch { /* ignore */ }
      }
    };
    try { wc.on('will-navigate', (event, maybeUrl) => guard(event, maybeUrl)); } catch { /* optional */ }
    try { wc.on('will-redirect', (event, maybeUrl) => guard(event, maybeUrl)); } catch { /* optional */ }
    try {
      wc.setWindowOpenHandler?.(({ url }) => {
        // Popups are never opened as new windows.  If the target is a normal
        // web address, reuse this view so the user's source session stays in
        // one controlled surface.
        if (!record.hidden && isAllowedNavigation(url, hostUrl())) {
          queueMicrotask(() => { try { wc.loadURL(url).catch(() => {}); } catch { /* ignore */ } });
        }
        return { action: 'deny' };
      });
    } catch { /* optional */ }
    const emit = () => { if (!record.hidden && active === record) sendEvent('navigated'); };
    try { wc.on('did-start-loading', () => { record.loading = true; emit(); }); } catch { /* optional */ }
    try { wc.on('did-stop-loading', () => { record.loading = false; emit(); }); } catch { /* optional */ }
    try {
      wc.on('did-navigate', (_event, url, httpResponseCode) => {
        if (!isAllowedNavigation(url, hostUrl())) return;
        record.url = String(url || record.url || '');
        record.httpStatus = Number(httpResponseCode) || 0;
        emit();
      });
    } catch { /* optional */ }
    try { wc.on('did-navigate-in-page', (_event, url) => { record.url = String(url || record.url || ''); emit(); }); } catch { /* optional */ }
    try { wc.on('page-title-updated', (_event, title) => { record.title = String(title || record.sourceName || ''); emit(); }); } catch { /* optional */ }
    try {
      wc.on('render-process-gone', (_event, details) => {
        record.closed = true;
        if (record.hidden || active !== record) return;
        try { sendEvent('crashed', { reason: String(details?.reason || 'unknown') }); } catch { /* ignore */ }
        closeActive('crashed');
      });
    } catch { /* optional */ }
  }

  function isUsable(record) {
    if (!record || record.closed) return false;
    try { if (record.wc?.isDestroyed?.()) return false; } catch { return false; }
    return record.hidden ? true : active === record;
  }

  function createRecord(source, hidden) {
    const win = getWindow();
    if (!win || win.isDestroyed?.()) throw bridgeError('BRIDGE_NOT_READY', 'DSH 主窗口不可用');
    const partition = partitionFor(source.id);
    const ses = session.fromPartition(partition);
    configureSession(ses);
    const view = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        allowRunningInsecureContent: false,
        spellcheck: false,
      },
    });
    const wc = view.webContents;
    if (!wc) throw bridgeError('INTERNAL', '无法创建内嵌浏览器视图');
    wc.setBackgroundColor?.('#ffffff');
    const record = {
      hidden: Boolean(hidden),
      sourceId: String(source.id),
      sourceName: String(source.sourceName || source.id),
      title: String(source.sourceName || source.id),
      partition,
      ses,
      view,
      wc,
      url: '',
      loading: false,
      httpStatus: 0,
      closed: false,
      destroyed: false,
    };
    attachViewEvents(record);
    return record;
  }

  function destroyRecord(record) {
    if (!record || record.destroyed) return;
    record.closed = true;
    record.destroyed = true;
    try { record.wc.stop?.(); } catch { /* ignore */ }
    try { record.wc.close?.({ waitForBeforeUnload: false }); } catch { /* ignore */ }
  }

  async function ensureView(source) {
    if (active && active.sourceId !== source.id) await closeActive('switched');
    if (active && active.wc?.isDestroyed?.()) await closeActive('gone');
    if (active) {
      active.sourceName = String(source.sourceName || active.sourceName || source.id);
      return active;
    }
    const win = getWindow();
    const record = createRecord(source, false);
    try { win.contentView.addChildView(record.view); } catch (error) {
      destroyRecord(record);
      throw bridgeError('INTERNAL', `无法添加内嵌浏览器视图：${error?.message || error}`);
    }
    try { record.view.setBounds(bounds); } catch { /* ignore */ }
    active = record;
    sendEvent('open');
    return record;
  }

  async function closeActive(reason = 'closed') {
    const record = active;
    active = null;
    if (!record) {
      sendEvent('closed', { reason });
      return false;
    }
    record.closed = true;
    try {
      const win = getWindow();
      if (win && !win.isDestroyed?.()) win.contentView?.removeChildView?.(record.view);
    } catch { /* ignore */ }
    destroyRecord(record);
    sendEvent('closed', { reason });
    return true;
  }

  function setBounds(raw) {
    bounds = sanitizeBounds(raw);
    if (!active) return;
    try {
      const win = getWindow();
      if (!win || win.isDestroyed?.()) return;
      const [width, height] = typeof win.getContentSize === 'function' ? win.getContentSize() : [20_000, 20_000];
      const x = Math.min(bounds.x, Math.max(0, Number(width) || 0));
      const y = Math.min(bounds.y, Math.max(0, Number(height) || 0));
      const w = Math.max(0, Math.min(bounds.width, (Number(width) || 20_000) - x));
      const h = Math.max(0, Math.min(bounds.height, (Number(height) || 20_000) - y));
      active.view.setBounds({ x, y, width: w, height: h });
    } catch { /* ignore */ }
  }

  function mapLoadError(error, record) {
    if (error?.code && /^[A-Z][A-Z0-9_]+$/.test(String(error.code)) && String(error.code) !== 'ERR_ABORTED') {
      return error;
    }
    const message = String(error?.message || error || '页面加载失败');
    if (error?.name === 'TimeoutError' || /TIMED_OUT|ERR_TIMED_OUT/i.test(message)) return bridgeError('TIMEOUT', '页面加载超时，请稍后重试');
    if (!isUsable(record)) return bridgeError('BROWSER_UNAVAILABLE', record?.hidden ? '后台网页视图不可用，请重试' : '内嵌浏览器已关闭或已切换书源');
    if (/ERR_ABORTED|\(-3\)/i.test(message)) return bridgeError('NETWORK', '页面加载被中断，请稍后重试');
    return bridgeError('NETWORK', `页面加载失败：${message.replace(/^Error:\s*/i, '')}`);
  }

  async function loadInView(record, url, { headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const safe = validateTargetUrl(url, hostUrl()).toString();
    const cleanHeaders = sanitizeHeaders(headers);
    let userAgent = '';
    for (const key of Object.keys(cleanHeaders)) {
      if (key.toLowerCase() === 'user-agent') { userAgent = cleanHeaders[key]; delete cleanHeaders[key]; }
    }
    if (userAgent) { try { record.wc.setUserAgent(userAgent); } catch { /* ignore */ } }
    const lines = headerLinesFor(cleanHeaders);
    record.httpStatus = 0;
    record.url = safe;
    let loadResult;
    try {
      const loadOptions = lines ? { extraHeaders: lines } : undefined;
      loadResult = record.wc.loadURL(safe, loadOptions);
    } catch (error) {
      throw mapLoadError(error, record);
    }
    try {
      await withTimeout(loadResult, sanitizeTimeout(timeoutMs), () => { try { record.wc.stop?.(); } catch { /* ignore */ } });
    } catch (error) {
      throw mapLoadError(error, record);
    }
    if (!isUsable(record)) throw bridgeError('BROWSER_UNAVAILABLE', record.hidden ? '后台网页视图不可用，请重试' : '内嵌浏览器已关闭或已切换书源');
    if (record.httpStatus === 401) throw bridgeError('LOGIN_REQUIRED', '该书源需要登录，请点击“登录此源”完成登录后重试');
    if (record.httpStatus === 402) throw bridgeError('NOT_ENTITLED', '该书源提示需要购买或权限不足，插件不会绕过付费限制');
    // Some Electron versions emit did-navigate before the loadURL promise
    // settles; the awaited loadURL above guarantees the final document.
    record.url = record.wc.getURL?.() || record.url;
    return record;
  }

  async function snapshot(record) {
    if (!isUsable(record)) throw bridgeError('BROWSER_UNAVAILABLE', record.hidden ? '后台网页视图不可用，请重试' : '内嵌浏览器已关闭或已切换书源');
    let html;
    try {
      html = await record.wc.executeJavaScript('(document.documentElement ? document.documentElement.outerHTML : "")', true);
    } catch (error) {
      throw bridgeError('SCRIPT_ERROR', `读取内嵌浏览器页面失败：${error?.message || error}`);
    }
    if (!isUsable(record)) throw bridgeError('BROWSER_UNAVAILABLE', record.hidden ? '后台网页视图不可用，请重试' : '内嵌浏览器已关闭或已切换书源');
    return {
      url: record.wc.getURL?.() || record.url || '',
      body: snapshotGuard(typeof html === 'string' ? html : String(html ?? '')),
      headers: {},
      status: 200,
    };
  }

  async function fetchViaWebview(spec) {
    const sourceId = String(spec?.sourceId ?? '').trim();
    if (!sourceId) throw bridgeError('BAD_REQUEST', '缺少书源 ID');
    if (String(spec?.method || 'GET').toUpperCase() !== 'GET') {
      throw bridgeError('BROWSER_UNSUPPORTED', '内嵌浏览器的 WebView 规则目前仅支持 GET 请求');
    }
    const source = await loadSourceRecord(sourceId);
    const target = validateTargetUrl(spec.url, hostUrl()).toString();
    // Automated WebView fetches run in a detached, throw-away WebContentsView.
    // It shares the source's persistent partition (so manually imported login
    // cookies apply) but never attaches to the window or navigates the visible
    // login/browsing view the user may currently be using.
    const record = createRecord(source, true);
    try {
      await loadInView(record, target, { headers: spec.headers, timeoutMs: spec.timeoutMs });
      const delay = sanitizeDelay(spec.delayMs);
      if (delay > 0) await sleep(delay);
      if (!isUsable(record)) throw bridgeError('BROWSER_UNAVAILABLE', '后台网页视图不可用，请重试');
      const script = String(spec.webJs ?? '').trim();
      if (script) {
        let result;
        try {
          result = await withTimeout(Promise.resolve(record.wc.executeJavaScript(script, true)), MAX_EXECUTE_SCRIPT_MS, () => {});
        } catch (error) {
          if (error?.code === 'TIMEOUT') throw bridgeError('SCRIPT_ERROR', 'WebView 页面脚本执行超时');
          throw bridgeError('SCRIPT_ERROR', `WebView 页面脚本执行失败：${error?.message || error}`);
        }
        if (!isUsable(record)) throw bridgeError('BROWSER_UNAVAILABLE', '后台网页视图不可用，请重试');
        if (typeof result === 'string' && result.trim()) {
          return {
            url: record.wc.getURL?.() || record.url || '',
            body: snapshotGuard(result),
            headers: {},
            status: 200,
          };
        }
      }
      return await snapshot(record);
    } finally {
      destroyRecord(record);
    }
  }

  async function loadSourceRecord(sourceId) {
    const id = String(sourceId ?? '').trim();
    if (!id || id.length > 256) throw bridgeError('BAD_REQUEST', '书源 ID 无效');
    const payload = await callHost(`/reading/api/source?id=${encodeURIComponent(id)}`, { method: 'GET' });
    const source = payload.source;
    if (!source || typeof source !== 'object') throw bridgeError('SOURCE_NOT_FOUND', '书源不存在');
    if (!source.sourceUrl && !source.loginUrl) throw bridgeError('INVALID_URL', '该书源没有可打开的登录页或主页地址');
    return source;
  }

  async function openForSource(sourceId, target) {
    const source = await loadSourceRecord(sourceId);
    const candidate = target === 'source' ? source.sourceUrl : (source.loginUrl || source.sourceUrl);
    // Legado sources commonly store loginUrl as a site-relative path
    // (for example "/login").  Resolve it against the source's base URL just
    // as the reading rules do; only the resulting absolute URL is validated.
    let resolved = candidate;
    try { resolved = new URL(String(candidate), String(source.sourceUrl || '')).toString(); } catch { /* validateTargetUrl reports it */ }
    const safe = validateTargetUrl(resolved, hostUrl()).toString();
    const record = await ensureView(source);
    await loadInView(record, safe, { timeoutMs: 25_000 });
    sendEvent('open');
    return getState();
  }

  async function controlAction(action) {
    const record = active;
    if (!record) throw bridgeError('NOT_FOUND', '当前没有打开的内嵌浏览器');
    const wc = record.wc;
    const name = String(action || '');
    if (name === 'back') {
      if (wc.navigationHistory?.canGoBack?.()) wc.navigationHistory.goBack();
      else if (wc.canGoBack?.()) wc.goBack();
    } else if (name === 'forward') {
      if (wc.navigationHistory?.canGoForward?.()) wc.navigationHistory.goForward();
      else if (wc.canGoForward?.()) wc.goForward();
    } else if (name === 'reload') {
      wc.reload?.();
    } else if (name === 'stop') {
      wc.stop?.();
    } else {
      throw bridgeError('BAD_REQUEST', '不支持的浏览器操作');
    }
    return getState();
  }

  async function importSession(sourceId) {
    const record = active;
    if (!record) throw bridgeError('BAD_REQUEST', '请先打开该书源的登录页面');
    if (String(sourceId) !== record.sourceId) throw bridgeError('BAD_REQUEST', '当前浏览器不在该书源的登录页面');
    let rawCookies;
    try { rawCookies = await record.ses.cookies.get({}); } catch (error) { throw bridgeError('INTERNAL', `读取登录会话失败：${error?.message || error}`); }
    const cookies = normalizeElectronCookies(rawCookies);
    if (!cookies.length) throw bridgeError('LOGIN_REQUIRED', '当前页面没有可导入的登录 Cookie，请先在浏览器中完成登录');
    const host = currentHost();
    let response;
    try {
      response = await fetch(new URL('/reading/api/source/session', host.url), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          cookie: host.cookie || '',
          'sec-fetch-site': 'same-origin',
        },
        body: JSON.stringify({ id: record.sourceId, cookies }),
        signal: deadlineSignal(10_000),
      });
    } catch (error) {
      throw bridgeError('BRIDGE_NOT_READY', `无法连接 DSH 阅读服务：${error?.message || error}`);
    }
    let payload = null;
    try { payload = await response.json(); } catch { /* handled below */ }
    if (!response.ok || !payload?.ok) {
      throw bridgeError(String(payload?.error?.code || 'IMPORT_FAILED'), String(payload?.error?.message || '导入登录会话失败'));
    }
    sendEvent('session-imported', { sourceId: record.sourceId, cookieCount: cookies.length });
    return {
      sourceId: record.sourceId,
      cookieCount: cookies.length,
      session: payload.session || payload.source?.browserSession || null,
      source: payload.source || null,
    };
  }

  async function clearSourceSession(sourceId) {
    const id = String(sourceId ?? '').trim();
    if (!id) throw bridgeError('BAD_REQUEST', '缺少书源 ID');
    if (active?.sourceId === id) await closeActive('cleared');
    const partition = partitionFor(id);
    const ses = session.fromPartition(partition);
    try { await ses.clearStorageData(); } catch (error) { throw bridgeError('INTERNAL', `清除浏览器会话失败：${error?.message || error}`); }
    try { await ses.clearCache?.(); } catch { /* optional */ }
    try { await ses.clearAuthCache?.(); } catch { /* optional */ }
    return { cleared: true };
  }

  function readJsonRequest(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_HTTP_BODY) { reject(bridgeError('BAD_REQUEST', '请求体过大')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { reject(bridgeError('BAD_REQUEST', '请求体必须是 JSON 对象')); return; }
          resolve(parsed);
        } catch { reject(bridgeError('BAD_REQUEST', '请求体不是合法的 JSON')); }
      });
      req.on('error', reject);
    });
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  async function handleHttp(req, res) {
    try {
      const auth = String(req.headers.authorization || '');
      const expected = `Bearer ${token}`;
      const a = Buffer.from(auth);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        sendJson(res, 401, { ok: false, error: { code: 'UNAUTHORIZED', message: '未授权的桌面桥请求' } });
        return;
      }
      const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const route = requestUrl.pathname;
      const method = String(req.method || 'GET').toUpperCase();
      if (method === 'GET' && route === '/status') {
        sendJson(res, 200, { ok: true, value: { protocolVersion: PROTOCOL_VERSION, active: publicActive() } });
        return;
      }
      if (method === 'POST' && route === '/fetch') {
        const body = await readJsonRequest(req);
        const value = await fetchViaWebview({
          sourceId: body.sourceId,
          url: body.url,
          method: body.method,
          headers: body.headers,
          webJs: body.webJs,
          delayMs: body.delayMs,
          timeoutMs: body.timeoutMs,
        });
        sendJson(res, 200, { ok: true, value });
        return;
      }
      if (method === 'POST' && route === '/session/clear') {
        const body = await readJsonRequest(req);
        sendJson(res, 200, { ok: true, value: await clearSourceSession(body.sourceId) });
        return;
      }
      if (method === 'POST' && route === '/view/close') {
        await closeActive('host-closed');
        sendJson(res, 200, { ok: true, value: { closed: true } });
        return;
      }
      if (route === '/session/export') {
        sendJson(res, 403, { ok: false, error: { code: 'USER_ACTION_REQUIRED', message: '登录会话只能由用户在 DSH 窗口中确认后导入' } });
        return;
      }
      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: '未知的桌面桥接口' } });
    } catch (error) {
      const code = String(error?.code || 'INTERNAL');
      const status = code === 'UNAUTHORIZED' ? 401
        : code === 'FORBIDDEN' || code === 'USER_ACTION_REQUIRED' ? 403
          : code === 'SOURCE_NOT_FOUND' || code === 'NOT_FOUND' ? 404
            : code === 'TIMEOUT' ? 504
              : code === 'BRIDGE_NOT_READY' ? 503
                : 400;
      sendJson(res, status, { ok: false, error: { code, message: String(error?.message || error) } });
    }
  }

  function registerIpc() {
    const handled = [];
    const handledEvents = [];
    const reply = (fn) => async (event, args) => {
      try {
        if (!isTrustedSender(event)) throw bridgeError('FORBIDDEN', '只允许 DSH 主窗口的阅读面板调用桌面桥');
        const result = await fn(args && typeof args === 'object' ? args : {});
        return { ok: true, ...(result && typeof result === 'object' ? result : { result }) };
      } catch (error) {
        return { ok: false, error: { code: String(error?.code || 'INTERNAL'), message: String(error?.message || error) } };
      }
    };
    const handle = (channel, fn) => { ipcMain.handle(channel, reply(fn)); handled.push(channel); };
    handle(IPC.getState, () => ({ state: getState() }));
    handle(IPC.open, ({ sourceId, target }) => openForSource(String(sourceId ?? ''), String(target ?? 'login')));
    handle(IPC.close, async () => { await closeActive('user'); return { state: getState() }; });
    handle(IPC.control, ({ action }) => controlAction(action));
    handle(IPC.importSession, ({ sourceId }) => importSession(String(sourceId ?? '')));
    const setBoundsListener = (event, raw) => {
      if (!isTrustedSender(event)) return;
      setBounds(raw);
    };
    ipcMain.on(IPC.setBounds, setBoundsListener);
    handledEvents.push([IPC.setBounds, setBoundsListener]);
    return () => {
      for (const channel of handled) { try { ipcMain.removeHandler(channel); } catch { /* ignore */ } }
      for (const [channel, listener] of handledEvents) { try { ipcMain.removeListener(channel, listener); } catch { /* ignore */ } }
    };
  }

  let cleanupIpc = null;
  let disposeListener = null;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Avoid unhandled rejection warnings if start-up fails before the caller awaits ready.
  ready.catch(() => {});

  function writeDiscovery() {
    fs.mkdirSync(dataDir, { recursive: true });
    const record = {
      protocolVersion: PROTOCOL_VERSION,
      port,
      token,
      pid: process.pid,
      platform: process.platform,
      version: String(app?.getVersion?.() || ''),
      startedAt: new Date().toISOString(),
    };
    const temp = `${discoveryPath}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(temp, 0o600); } catch { /* Windows ACLs are managed by the profile directory */ }
    fs.renameSync(temp, discoveryPath);
  }

  function removeDiscovery() {
    try {
      const raw = JSON.parse(fs.readFileSync(discoveryPath, 'utf8'));
      if (raw?.token === token && Number(raw?.pid) === process.pid) fs.rmSync(discoveryPath, { force: true });
    } catch { /* not ours or already gone */ }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try { const off = cleanupIpc; cleanupIpc = null; off?.(); } catch { /* ignore */ }
    try { if (disposeListener) app?.removeListener?.('before-quit', disposeListener); } catch { /* ignore */ }
    try { closeActive('disposed'); } catch { /* ignore */ }
    try { server?.close?.(); } catch { /* ignore */ }
    removeDiscovery();
  }

  function start() {
    if (disposed) return;
    cleanupIpc = registerIpc();
    if (app?.on) {
      disposeListener = () => dispose();
      app.on('before-quit', disposeListener);
    }
    server = http.createServer((req, res) => { handleHttp(req, res).catch(() => { try { res.destroy(); } catch { /* ignore */ } }); });
    server.on('error', (error) => {
      rejectReady(error);
      try { cleanupIpc?.(); } catch { /* ignore */ }
      cleanupIpc = null;
      disposed = true;
    });
    server.listen(0, '127.0.0.1', () => {
      try {
        const address = server.address();
        port = typeof address === 'object' && address ? address.port : 0;
        writeDiscovery();
        resolveReady();
      } catch (error) {
        try { server.close(); } catch { /* ignore */ }
        rejectReady(error);
      }
    });
  }

  start();

  return {
    ready,
    IPC,
    protocolVersion: PROTOCOL_VERSION,
    getState,
    dispose,
    closeActive,
    setBounds,
    partitionFor,
  };
}

module.exports = {
  createReadingBridge,
  PROTOCOL_VERSION,
  IPC,
  MAX_RESPONSE_CHARS,
  MAX_COOKIES,
  defaultDataDir,
  validateTargetUrl,
  validateHttpUrl,
  isAllowedNavigation,
  isAllowedSubresource,
  partitionFor,
  sanitizeBounds,
  sanitizeTimeout,
  sanitizeDelay,
  sanitizeHeaders,
  normalizeElectronCookies,
  snapshotGuard,
};
