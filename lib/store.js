import fs from 'node:fs/promises';
import path from 'node:path';
import { shortHash, safeJsonParse } from './util.js';
import { PUBLIC_RELAY_URL } from './share/relay.js';

const DEFAULT_SETTINGS = Object.freeze({
  fontPx: 19,
  lineHeight: 1.9,
  theme: 'paper',
  maxSearchSources: 8,
  searchTimeoutMs: 18000,
  requestTimeoutMs: 20000,
  maxConcurrentRequests: 12,
  allowPrivateHosts: false,
  browserBridge: { enabled: false },
  share: { enabled: true, port: 0, remote: { enabled: false, baseUrl: PUBLIC_RELAY_URL, token: '', accountId: '', accountBoundAt: '' } },
  contentCacheMaxEntries: 300,
  appearance: {},
});

async function readJsonFile(file, fallback) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) {
      try {
        const backup = `${file}.corrupt-${Date.now()}`;
        await fs.rename(file, backup);
      } catch { /* ignore */ }
      return fallback;
    }
    throw error;
  }
}

// Plugin-owned persistence. It deliberately does not touch DSH session events or
// the profile store: reading data lives under <DSH_HOME>/plugins-data/uselessplugin-reading.
export class ReadingStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.cacheDir = path.join(dataDir, 'cache');
    this.contentCacheDir = path.join(this.cacheDir, 'content');
    this.tocCacheDir = path.join(this.cacheDir, 'toc');
    this.writeChains = new Map();
    this.sources = [];
    this.shelf = [];
    this.annotations = [];
    this.settings = { ...DEFAULT_SETTINGS, browserBridge: { ...DEFAULT_SETTINGS.browserBridge }, share: { ...DEFAULT_SETTINGS.share, remote: { ...DEFAULT_SETTINGS.share.remote } }, appearance: {} };
    this.cookies = { jar: {}, named: {} };
    this.vars = {};
    this.kv = {};
  }

  async init() {
    await fs.mkdir(this.contentCacheDir, { recursive: true });
    await fs.mkdir(this.tocCacheDir, { recursive: true });
    const [sources, shelf, annotations, settings, cookies, vars, kv] = await Promise.all([
      readJsonFile(path.join(this.dataDir, 'sources.json'), []),
      readJsonFile(path.join(this.dataDir, 'shelf.json'), []),
      readJsonFile(path.join(this.dataDir, 'annotations.json'), []),
      readJsonFile(path.join(this.dataDir, 'settings.json'), {}),
      readJsonFile(path.join(this.dataDir, 'cookies.json'), { jar: {}, named: {} }),
      readJsonFile(path.join(this.dataDir, 'vars.json'), {}),
      readJsonFile(path.join(this.dataDir, 'kv.json'), {}),
    ]);
    this.sources = Array.isArray(sources) ? sources : [];
    this.shelf = Array.isArray(shelf) ? shelf : [];
    this.annotations = Array.isArray(annotations) ? annotations : [];
    this.settings = {
      ...DEFAULT_SETTINGS, ...(settings || {}),
      browserBridge: { ...DEFAULT_SETTINGS.browserBridge, ...(settings?.browserBridge || {}) },
      share: {
        ...DEFAULT_SETTINGS.share,
        ...(settings?.share && typeof settings.share === 'object' ? settings.share : {}),
        remote: {
          ...DEFAULT_SETTINGS.share.remote,
          ...(settings?.share?.remote && typeof settings.share.remote === 'object' ? settings.share.remote : {}),
        },
      },
      appearance: settings && typeof settings.appearance === 'object' && !Array.isArray(settings.appearance) ? { ...settings.appearance } : {},
    };
    this.cookies = {
      jar: cookies && typeof cookies.jar === 'object' ? cookies.jar : {},
      named: cookies && typeof cookies.named === 'object' ? cookies.named : {},
    };
    this.vars = vars && typeof vars === 'object' ? vars : {};
    this.kv = kv && typeof kv === 'object' ? kv : {};
    return this;
  }

  async _writeJson(file, data) {
    const previous = this.writeChains.get(file) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
      await fs.rename(tmp, file);
    });
    this.writeChains.set(file, next);
    try {
      await next;
    } finally {
      if (this.writeChains.get(file) === next) this.writeChains.delete(file);
    }
  }

  _saveSources() { return this._writeJson(path.join(this.dataDir, 'sources.json'), this.sources); }
  _saveShelf() { return this._writeJson(path.join(this.dataDir, 'shelf.json'), this.shelf); }
  _saveAnnotations() { return this._writeJson(path.join(this.dataDir, 'annotations.json'), this.annotations); }
  _saveSettings() { return this._writeJson(path.join(this.dataDir, 'settings.json'), this.settings); }
  _saveCookies() { return this._writeJson(path.join(this.dataDir, 'cookies.json'), this.cookies); }
  _saveVars() { return this._writeJson(path.join(this.dataDir, 'vars.json'), this.vars); }
  _saveKv() { return this._writeJson(path.join(this.dataDir, 'kv.json'), this.kv); }

  getSettings() {
    return JSON.parse(JSON.stringify(this.settings));
  }

  async updateSettings(patch) {
    const next = { ...this.settings };
    for (const key of ['fontPx', 'lineHeight', 'maxSearchSources', 'searchTimeoutMs', 'requestTimeoutMs', 'maxConcurrentRequests', 'allowPrivateHosts', 'contentCacheMaxEntries']) {
      if (patch && Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key];
    }
    if (patch?.theme && ['paper', 'sepia', 'green', 'dark'].includes(patch.theme)) next.theme = patch.theme;
    if (patch?.browserBridge && typeof patch.browserBridge === 'object') next.browserBridge = { ...next.browserBridge, ...patch.browserBridge };
    if (patch?.share && typeof patch.share === 'object') next.share = { ...next.share, ...patch.share };
    if (patch && typeof patch.appearance === 'object' && !Array.isArray(patch.appearance)) next.appearance = { ...patch.appearance };
    this.settings = next;
    await this._saveSettings();
    return this.getSettings();
  }

  getSource(id) {
    return this.sources.find((s) => s.id === id) || null;
  }

  getSourceByUrl(url) {
    return this.sources.find((s) => s.sourceUrl === url) || null;
  }

  async upsertSource(record) {
    const index = this.sources.findIndex((s) => s.id === record.id);
    if (index >= 0) this.sources[index] = record;
    else this.sources.push(record);
    await this._saveSources();
    return record;
  }

  async setSources(records) {
    this.sources = records;
    await this._saveSources();
  }

  async removeSource(id) {
    const index = this.sources.findIndex((s) => s.id === id);
    if (index < 0) return false;
    this.sources.splice(index, 1);
    delete this.cookies.jar[id];
    delete this.cookies.named[id];
    delete this.vars[id];
    for (const key of Object.keys(this.kv)) if (key.startsWith(`${id}:`)) delete this.kv[key];
    await Promise.all([this._saveSources(), this._saveCookies(), this._saveVars(), this._saveKv()]);
    return true;
  }

  getShelf(bookId) {
    return this.shelf.find((item) => item.bookId === bookId) || null;
  }

  listShelf() {
    return this.shelf.map((item) => JSON.parse(JSON.stringify(item)));
  }

  async upsertShelf(item) {
    const index = this.shelf.findIndex((x) => x.bookId === item.bookId);
    if (index >= 0) this.shelf[index] = item;
    else this.shelf.push(item);
    await this._saveShelf();
    return item;
  }

  async removeShelf(bookId) {
    const index = this.shelf.findIndex((x) => x.bookId === bookId);
    if (index < 0) return false;
    this.shelf.splice(index, 1);
    await this._saveShelf();
    return true;
  }

  async updateProgress(bookId, patch) {
    const item = this.getShelf(bookId);
    if (!item) return null;
    item.progress = { ...(item.progress || {}), ...patch };
    item.lastReadAt = new Date().toISOString();
    await this._saveShelf();
    return JSON.parse(JSON.stringify(item));
  }

  // ---- reading annotations ----
  listAnnotations(bookId, chapterIndex) {
    const result = this.annotations
      .filter((item) => !bookId || item.bookId === bookId)
      .filter((item) => chapterIndex == null || Number(item.chapterIndex) === Number(chapterIndex))
      .map((item) => JSON.parse(JSON.stringify(item)));
    result.sort((a, b) => (Number(a.startParagraph) - Number(b.startParagraph))
      || (Number(a.startOffset) - Number(b.startOffset))
      || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return result;
  }

  getAnnotation(id) {
    const item = this.annotations.find((entry) => entry.id === id);
    return item ? JSON.parse(JSON.stringify(item)) : null;
  }

  async upsertAnnotation(record) {
    const index = this.annotations.findIndex((entry) => entry.id === record.id);
    if (index >= 0) this.annotations[index] = record;
    else this.annotations.push(record);
    await this._saveAnnotations();
    return JSON.parse(JSON.stringify(record));
  }

  async removeAnnotation(id) {
    const index = this.annotations.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.annotations.splice(index, 1);
    await this._saveAnnotations();
    return true;
  }

  // ---- cookies ----
  getCookieJar(sourceId) {
    return Array.isArray(this.cookies.jar[sourceId]) ? this.cookies.jar[sourceId] : [];
  }

  async setCookieJar(sourceId, jar) {
    this.cookies.jar[sourceId] = jar;
    await this._saveCookies();
  }

  getNamedCookie(sourceId, name) {
    return this.cookies.named?.[sourceId]?.[name] ?? '';
  }

  async setNamedCookie(sourceId, name, value) {
    if (!this.cookies.named[sourceId]) this.cookies.named[sourceId] = {};
    if (value === null || value === undefined || value === '') delete this.cookies.named[sourceId][name];
    else this.cookies.named[sourceId][name] = String(value);
    await this._saveCookies();
  }

  async clearCookies(sourceId) {
    delete this.cookies.jar[sourceId];
    delete this.cookies.named[sourceId];
    await this._saveCookies();
  }

  // ---- store / source variables ----
  getSourceVars(sourceId) {
    return { ...(this.vars[sourceId] || {}) };
  }

  async setSourceVars(sourceId, varsObj) {
    this.vars[sourceId] = { ...(this.vars[sourceId] || {}), ...varsObj };
    await this._saveVars();
  }

  async clearSourceVars(sourceId) {
    delete this.vars[sourceId];
    await this._saveVars();
  }

  getKv(sourceId, key, fallback = '') {
    const full = `${sourceId}:${key}`;
    return Object.prototype.hasOwnProperty.call(this.kv, full) ? this.kv[full] : fallback;
  }

  async setKv(sourceId, key, value) {
    this.kv[`${sourceId}:${key}`] = value;
    await this._saveKv();
  }

  async deleteKv(sourceId, key) {
    delete this.kv[`${sourceId}:${key}`];
    await this._saveKv();
  }

  // ---- cache ----
  tocCachePath(bookId) {
    return path.join(this.tocCacheDir, `${bookId}.json`);
  }

  async getCachedToc(bookId, sourceHash) {
    const data = await readJsonFile(this.tocCachePath(bookId), null);
    if (!data || data.sourceHash !== sourceHash) return null;
    return data;
  }

  async setCachedToc(bookId, record) {
    await this._writeJson(this.tocCachePath(bookId), record);
  }

  contentCachePath(sourceId, chapterUrl, sourceHash) {
    return path.join(this.contentCacheDir, `${shortHash(`${sourceId}\n${chapterUrl}\n${sourceHash}`, 32)}.json`);
  }

  async getCachedContent(sourceId, chapterUrl, sourceHash) {
    const data = await readJsonFile(this.contentCachePath(sourceId, chapterUrl, sourceHash), null);
    return data;
  }

  async setCachedContent(sourceId, chapterUrl, sourceHash, record) {
    await this._writeJson(this.contentCachePath(sourceId, chapterUrl, sourceHash), record);
    // Opportunistic pruning; never blocks correctness.
    if (Math.random() < 0.05) await this.pruneContentCache().catch(() => {});
  }

  async pruneContentCache() {
    const max = this.settings.contentCacheMaxEntries || 300;
    const names = await fs.readdir(this.contentCacheDir).catch(() => []);
    if (names.length <= max) return;
    const stats = await Promise.all(names.filter((n) => n.endsWith('.json')).map(async (name) => {
      const stat = await fs.stat(path.join(this.contentCacheDir, name)).catch(() => null);
      return stat ? { name, mtimeMs: stat.mtimeMs } : null;
    }));
    const valid = stats.filter(Boolean).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const remove = valid.slice(0, Math.max(0, valid.length - max));
    await Promise.all(remove.map((item) => fs.unlink(path.join(this.contentCacheDir, item.name)).catch(() => {})));
  }

  async clearCache() {
    await Promise.all([this.contentCacheDir, this.tocCacheDir].map(async (dir) => {
      const names = await fs.readdir(dir).catch(() => []);
      await Promise.all(names.map((name) => fs.unlink(path.join(dir, name)).catch(() => {})));
    }));
  }

  async getCookieHeader(sourceId, url) {
    return cookieHeaderForUrl(this.getCookieJar(sourceId), url);
  }
}

// ---- Cookie jar helpers (pure, exported for tests) ----
export function parseSetCookie(header, requestUrl) {
  const parts = String(header).split(';').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const [nameValue, ...attrs] = parts;
  const eq = nameValue.indexOf('=');
  if (eq <= 0) return null;
  const name = nameValue.slice(0, eq).trim();
  const value = nameValue.slice(eq + 1).trim();
  let parsed;
  try { parsed = new URL(requestUrl); } catch { return null; }
  const cookie = { name, value, domain: parsed.hostname.toLowerCase(), hostOnly: true, path: defaultCookiePath(parsed.pathname), expires: null, secure: false, httpOnly: false, sameSite: '' };
  for (const attr of attrs) {
    const idx = attr.indexOf('=');
    const key = (idx >= 0 ? attr.slice(0, idx) : attr).trim().toLowerCase();
    const val = idx >= 0 ? attr.slice(idx + 1).trim() : '';
    if (key === 'domain' && val) {
      const d = val.replace(/^\./, '').toLowerCase();
      if (parsed.hostname === d || parsed.hostname.endsWith(`.${d}`)) { cookie.domain = d; cookie.hostOnly = false; }
    } else if (key === 'path' && val.startsWith('/')) cookie.path = val;
    else if (key === 'expires') { const t = Date.parse(val); if (Number.isFinite(t)) cookie.expires = t; }
    else if (key === 'max-age') { const s = Number(val); if (Number.isFinite(s)) cookie.expires = Date.now() + s * 1000; }
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'samesite') cookie.sameSite = val.toLowerCase();
  }
  return cookie;
}

function defaultCookiePath(pathname) {
  if (!pathname || !pathname.startsWith('/')) return '/';
  const idx = pathname.lastIndexOf('/');
  return idx <= 0 ? '/' : pathname.slice(0, idx);
}

function domainMatches(host, domain, hostOnly) {
  const h = host.toLowerCase();
  const d = domain.toLowerCase();
  return hostOnly ? h === d : (h === d || h.endsWith(`.${d}`));
}

function pathMatches(pathname, cookiePath) {
  if (!cookiePath || cookiePath === '/') return true;
  return pathname === cookiePath || pathname.startsWith(cookiePath.endsWith('/') ? cookiePath : `${cookiePath}/`) || pathname.startsWith(cookiePath);
}

export function cookieHeaderForUrl(jar, url) {
  let parsed;
  try { parsed = new URL(url); } catch { return ''; }
  const now = Date.now();
  return (jar || [])
    .filter((c) => (!c.expires || c.expires > now) && domainMatches(parsed.hostname, c.domain, c.hostOnly) && pathMatches(parsed.pathname, c.path) && (!c.secure || parsed.protocol === 'https:'))
    .sort((a, b) => (b.path?.length || 0) - (a.path?.length || 0))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

export function updateCookieJar(jar, url, setCookieHeaders) {
  const next = (jar || []).slice();
  const now = Date.now();
  for (const raw of setCookieHeaders || []) {
    const c = parseSetCookie(raw, url);
    if (!c) continue;
    const idx = next.findIndex((x) => x.name === c.name && x.domain === c.domain && x.path === c.path);
    if (c.expires && c.expires <= now) {
      if (idx >= 0) next.splice(idx, 1);
      continue;
    }
    if (idx >= 0) next[idx] = c;
    else {
      if (next.length >= 300) next.shift();
      next.push(c);
    }
  }
  return next;
}

export function cookieHeaderToJar(sourceId, url, cookieHeader) {
  const jar = [];
  for (const part of String(cookieHeader || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const c = parseSetCookie(part.trim(), url);
    if (c) jar.push(c);
  }
  return jar;
}

export function decodeStoredJson(raw, fallback) {
  return safeJsonParse(raw, fallback);
}
