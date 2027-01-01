// Client for the user-owned VPS relay ("push" mode).
//
// The plugin pushes an authoritative list of published / offline share-room
// snapshots to a small relay server on the user's VPS. Readers browse those
// rooms from the share board ("广场") inside the DSH plugin, without needing
// this machine to be online; the relay has no public browser pages and its
// read APIs require a plugin reader/account credential. Only what is already
// visible on the published page is pushed: sanitized HTML, title, summary,
// access mode and the SHA-256 hash of an optional access code. Drafts,
// sources, cookies, shelf data and plaintext access codes never leave here.

// Default public relay origin; users can still override it with their own
// self-hosted relay address in Settings.
export const PUBLIC_RELAY_URL = 'https://share.cxywh.cn';

function cleanBaseUrl(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function resolveBaseUrl(config) {
  const baseUrl = cleanBaseUrl(config?.baseUrl) || PUBLIC_RELAY_URL;
  if (!baseUrl) throw new Error('分享中继地址为空，请先在设置中填写中继地址');
  return baseUrl;
}

// The relay refuses enrollment and room APIs unless the request identifies
// itself as the plugin. Browsers cannot attach this header in a navigation and
// cannot send custom headers cross-origin without a CORS preflight the relay
// never grants, so pasting a share URL into a browser cannot reach rooms.
const PLUGIN_HEADER = { 'X-Reading-Plugin': '1' };

// Node/undici surfaces connection failures as TypeError("fetch failed") and
// hides the real reason in error.cause. These are worth one or two quick
// retries because a transient reset or connect timeout usually succeeds on a
// fresh connection (especially behind CDNs like Cloudflare).
const RETRYABLE_CAUSES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE',
  'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EAI_AGAIN', 'ENOTFOUND',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CLOSED', 'UND_ERR_DESTROYED',
  'UND_ERR_ABORTED',
]);

function collectCauseCodes(error) {
  const codes = [];
  const seen = new Set();
  const visit = (value, depth) => {
    if (!value || depth > 4 || seen.has(value)) return;
    if (typeof value === 'string') { codes.push(value); return; }
    if (typeof value !== 'object') return;
    seen.add(value);
    if (typeof value.code === 'string' && value.code) codes.push(value.code);
    if (Array.isArray(value.errors)) {
      for (const inner of value.errors) visit(inner, depth + 1);
    }
    if (value.cause) visit(value.cause, depth + 1);
  };
  visit(error, 0);
  return codes;
}

// Returns a stable cause code for a network-level failure, or '' when the
// error is not a connection problem (HTTP errors, parse errors, timeouts...).
export function relayNetworkCause(error) {
  if (!error) return '';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return '';
  const codes = collectCauseCodes(error.cause);
  const known = codes.find((code) => RETRYABLE_CAUSES.has(code));
  if (known) return known;
  const isFetchFail = error.name === 'TypeError'
    && /fetch failed|network/i.test(String(error.message || ''));
  if (isFetchFail) return codes[0] || error.relayCauseCode || 'NETWORK';
  return error.relayCauseCode || '';
}

export function formatRelayNetworkError(error) {
  if (!error) return '';
  if (error.name === 'TimeoutError' || error.name === 'AbortError') {
    return '请求超时，请检查网络或稍后重试';
  }
  const code = relayNetworkCause(error);
  if (!code) return '';
  const detail = code && code !== 'NETWORK' ? `（${code}）` : '';
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || code === 'ENETDOWN') {
    return `无法连接分享中继，请检查网络后重试${detail}`;
  }
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    return `连接分享中继超时，请检查网络后重试${detail}`;
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED' || code.startsWith('UND_ERR_')) {
    return `与分享中继的连接被中断，请稍后重试${detail}`;
  }
  return `无法连接分享中继，请检查网络后重试${detail}`;
}

function newClientKey() {
  try {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/-/g, '');
  } catch { /* fall through */ }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

async function readResponse(res) {
  const text = await res.text().catch(() => '');
  if (!text) return null;
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

function relayError(res, payload, prefix = 'VPS 中继') {
  const code = typeof payload?.error === 'string' ? payload.error : '';
  const error = new Error(payload?.error ? `${prefix}返回 ${res.status}：${payload.error}` : `${prefix}返回 HTTP ${res.status}`);
  error.status = res.status;
  error.code = code;
  if (payload && typeof payload === 'object') error.payload = payload;
  return error;
}

export class ShareRelayClient {
  constructor({ fetchImpl = null, timeoutMs = 15000, retryDelaysMs = [300, 900] } = {}) {
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.timeoutMs = timeoutMs;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : [300, 900];
  }

  // Performs a relay request with a fresh timeout per attempt and retries only
  // network-level failures. HTTP error responses are never retried here.
  async _fetch(url, init = {}) {
    const delays = this.retryDelaysMs;
    let attempt = 0;
    for (;;) {
      try {
        return await this.fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw error;
        const code = relayNetworkCause(error);
        if (!code) throw error;
        if (attempt >= delays.length) {
          try { error.relayCauseCode = code; } catch { /* frozen error */ }
          throw error;
        }
        const delay = Math.max(0, Number(delays[attempt]) || 0);
        attempt += 1;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  async sync(config, rooms) {
    const baseUrl = cleanBaseUrl(config?.baseUrl);
    if (!baseUrl) throw new Error('VPS 中继地址为空');
    const headers = { 'Content-Type': 'application/json' };
    if (config?.token) headers.Authorization = `Bearer ${config.token}`;
    const res = await this._fetch(`${baseUrl}/api/rooms/sync`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ rooms: Array.isArray(rooms) ? rooms : [] }),
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload);
    return payload || { ok: true };
  }

  // Create a personal account on a multi-tenant relay. Returns the token once;
  // callers must store it locally.
  async register(config, { invite = '', name = '', installId = '' } = {}) {
    const baseUrl = cleanBaseUrl(config?.baseUrl);
    if (!baseUrl) throw new Error('中继地址为空');
    const res = await this._fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...PLUGIN_HEADER },
      body: JSON.stringify({
        invite: String(invite || ''),
        name: String(name || '').slice(0, 80),
        installId: String(installId || '').slice(0, 128),
      }),
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload);
    if (!payload || typeof payload.token !== 'string' || !payload.token) throw new Error('VPS 中继未返回令牌');
    return payload;
  }

  // Enroll an anonymous read-only reader token so plugin users without a
  // publishing account can still browse the public square. Only valid while
  // the relay allows registration.
  async registerReader(config = {}) {
    const baseUrl = resolveBaseUrl(config);
    const res = await this._fetch(`${baseUrl}/api/reader/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...PLUGIN_HEADER },
      body: '{}',
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload, '分享中继');
    if (!payload || typeof payload.token !== 'string' || !payload.token) throw new Error('分享中继未返回阅读令牌');
    return payload;
  }

  async account(config) {
    const baseUrl = cleanBaseUrl(config?.baseUrl);
    if (!baseUrl) throw new Error('中继地址为空');
    const headers = { Accept: 'application/json' };
    if (config?.token) headers.Authorization = `Bearer ${config.token}`;
    const res = await this._fetch(`${baseUrl}/api/account`, {
      method: 'GET',
      headers,
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload);
    return payload || { ok: true };
  }

  async health(config) {
    const baseUrl = cleanBaseUrl(config?.baseUrl);
    if (!baseUrl) throw new Error('VPS 中继地址为空');
    const res = await this._fetch(`${baseUrl}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    const payload = await readResponse(res);
    if (!res.ok) throw new Error(`VPS 中继返回 HTTP ${res.status}`);
    return payload || { ok: true };
  }

  // Public discover feed: every published room on the relay (metadata only).
  async discoverRooms(config = {}) {
    const baseUrl = resolveBaseUrl(config);
    const headers = { Accept: 'application/json', ...PLUGIN_HEADER };
    if (config?.token) headers.Authorization = `Bearer ${config.token}`;
    const res = await this._fetch(`${baseUrl}/api/rooms`, {
      method: 'GET',
      headers,
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload, '分享中继');
    return payload || { ok: true, rooms: [] };
  }

  // Read one published room; `code` is required only for code-protected rooms.
  async discoverRoom(config = {}, roomId, code = '') {
    const baseUrl = resolveBaseUrl(config);
    const id = encodeURIComponent(String(roomId || ''));
    let url = `${baseUrl}/api/room/${id}`;
    if (code) url += `?code=${encodeURIComponent(String(code))}`;
    const headers = { Accept: 'application/json', ...PLUGIN_HEADER };
    if (config?.token) headers.Authorization = `Bearer ${config.token}`;
    const res = await this._fetch(url, {
      method: 'GET',
      headers,
    });
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload, '分享中继');
    return payload || { ok: true };
  }

  // ---- Interactions on published rooms: likes and comments ----
  async _interactionRequest(method, config, path, { query = '', body = null } = {}) {
    const baseUrl = resolveBaseUrl(config);
    const headers = { Accept: 'application/json', ...PLUGIN_HEADER };
    if (config?.token) headers.Authorization = `Bearer ${config.token}`;
    const init = { method, headers };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await this._fetch(`${baseUrl}${path}${query}`, init);
    const payload = await readResponse(res);
    if (!res.ok) throw relayError(res, payload, '分享中继');
    return payload || { ok: true };
  }

  async discoverInteractions(config = {}, roomId, code = '') {
    const id = encodeURIComponent(String(roomId || ''));
    const query = code ? `?code=${encodeURIComponent(String(code))}` : '';
    return this._interactionRequest('GET', config, `/api/room/${id}/interactions`, { query });
  }

  async setLike(config = {}, roomId, liked, code = '') {
    const id = encodeURIComponent(String(roomId || ''));
    const body = { liked: Boolean(liked) };
    if (code) body.code = String(code);
    return this._interactionRequest('POST', config, `/api/room/${id}/like`, { body });
  }

  async addComment(config = {}, roomId, { content = '', name = '' } = {}, code = '') {
    const id = encodeURIComponent(String(roomId || ''));
    // clientKey is generated once per logical comment, so retries that reuse
    // the body are deduplicated by newer relays if the first attempt actually
    // reached the server but its response was lost.
    const body = { content: String(content || ''), name: String(name || ''), clientKey: newClientKey() };
    if (code) body.code = String(code);
    return this._interactionRequest('POST', config, `/api/room/${id}/comments`, { body });
  }

  async deleteComment(config = {}, roomId, commentId, code = '') {
    const id = encodeURIComponent(String(roomId || ''));
    const body = { commentId: String(commentId || '') };
    if (code) body.code = String(code);
    return this._interactionRequest('POST', config, `/api/room/${id}/comment/delete`, { body });
  }
}
