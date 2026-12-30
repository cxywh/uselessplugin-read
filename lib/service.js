// ReadingService is the single host-side entry point shared by the HTTP API and
// the Agent tools. The client never talks to book sources directly.

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReadingStore } from './store.js';
import { HttpFetcher } from './net.js';
import { DesktopBridgeClient } from './desktop-bridge.js';
import { ErrorCode, ReadingError, toPublicError } from './errors.js';
import {
  countSourceCategories, normalizeCategoryFilter, sourceMatchesAnyCategory,
} from './source-categories.js';
import {
  bookIdFor, decodeBookRef, encodeBookRef, isHttpUrl, nowIso, clampInt, truncate,
  chapterIdFor, shortHash,
} from './util.js';
import {
  normalizeSource, describeSource, sourceHasScript, isSourceTrusted, ensureSourceTrusted, searchSource,
  getBookInfo, getToc as fetchToc, getChapterContent,
} from './legado/source.js';
import { aiStatus, runAssistant, validateAiMessages } from './ai.js';
import { EvolutionManager, normalizeAppearance, validateReaderPatch } from './evolution.js';

export const API_PREFIX = '/reading/api';
export const DEFAULT_TEST_KEYWORD = '我';
const DEFAULT_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_SOURCE_COUNT = 1000;
const MAX_CHAPTERS_RESPONSE = 50000;
const TOOL_TEXT_LIMIT = 12000;
const SESSION_MAX_COOKIES = 300;
const SESSION_MAX_COOKIE_VALUE = 8192;
const SESSION_COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const UNTRUSTED_SEARCH_RESTRICTION = '未信任脚本源仅返回搜索结果，不能用于查看详情、目录、正文、加入书架或刷新内容';
const ANNOTATION_COLORS = new Set(['yellow', 'green', 'blue', 'pink', 'purple']);
const ANNOTATION_MAX_NOTE = 4000;
const ANNOTATION_MAX_QUOTE = 2000;

function text(value, max = 1000) {
  const s = String(value ?? '').replace(/\u0000/g, '').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function annotationText(value, max) {
  return String(value ?? '').replace(/\u0000/g, '').replace(/\r\n/g, '\n').slice(0, max);
}

function annotationInt(value, name, min = 0) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new ReadingError(ErrorCode.BAD_REQUEST, `${name} 不合法`);
  return n;
}

function compactBook(book) {
  return {
    bookId: book.bookId || bookIdFor(book.sourceId, book.bookUrl),
    bookRef: book.bookRef,
    sourceId: book.sourceId,
    sourceName: book.sourceName,
    sourceType: Number(book.sourceType || 0) || 0,
    bookUrl: book.bookUrl,
    tocUrl: book.tocUrl || '',
    name: text(book.name, 240),
    author: text(book.author, 160),
    kind: text(book.kind, 120),
    wordCount: text(book.wordCount, 64),
    lastChapter: text(book.lastChapter, 260),
    intro: text(book.intro, 4000),
    coverUrl: book.coverUrl || '',
  };
}

function shelfView(item) {
  if (!item) return null;
  return {
    ...item,
    progress: item.progress ? { ...item.progress } : null,
    chapterCount: item.chapterCount ?? null,
    latestChapterTitle: item.latestChapterTitle || '',
    hasUpdate: Boolean(item.hasUpdate),
  };
}

// The desktop bridge already normalises cookies before POSTing them here, but
// this route is also reachable by same-origin scripts/tests, so validate again.
function normalizeImportedCookies(rawList) {
  if (!Array.isArray(rawList)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'cookies 必须是数组');
  if (rawList.length > SESSION_MAX_COOKIES) throw new ReadingError(ErrorCode.BAD_REQUEST, `登录 Cookie 数量超过上限（最多 ${SESSION_MAX_COOKIES} 条）`);
  const now = Date.now();
  const out = [];
  const seen = new Set();
  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'Cookie 格式不正确');
    const name = String(raw.name ?? '').trim();
    const value = String(raw.value ?? '');
    const originalDomain = String(raw.domain ?? '').trim().toLowerCase();
    const domain = originalDomain.replace(/^\.+/, '');
    if (!name || !SESSION_COOKIE_NAME.test(name) || name.length > 256) throw new ReadingError(ErrorCode.BAD_REQUEST, 'Cookie 名称不合法或过长');
    if (value.length > SESSION_MAX_COOKIE_VALUE || /[\u0000-\u001f\u007f;]/.test(value)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'Cookie 值不合法或过大');
    if (!domain || domain.length > 253 || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || domain.includes('..')) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, 'Cookie 域名不合法');
    }
    let expires = null;
    const hasExpires = Object.prototype.hasOwnProperty.call(raw, 'expires') && raw.expires !== null && raw.expires !== '';
    const hasExpirationDate = !hasExpires && Object.prototype.hasOwnProperty.call(raw, 'expirationDate') && raw.expirationDate !== null && raw.expirationDate !== '';
    if (hasExpires || hasExpirationDate) {
      const n = Number(hasExpires ? raw.expires : raw.expirationDate);
      if (!Number.isFinite(n)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'Cookie 过期时间不合法');
      if (n > 0) expires = Math.round(hasExpirationDate ? n * 1000 : n);
    }
    if (expires !== null && expires <= now) continue;
    const path = typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 1024) || '/' : '/';
    const sameSite = ['strict', 'lax', 'none', ''].includes(String(raw.sameSite || '').toLowerCase()) ? String(raw.sameSite || '').toLowerCase() : '';
    const cookie = {
      name, value, domain,
      hostOnly: typeof raw.hostOnly === 'boolean' ? raw.hostOnly : !originalDomain.startsWith('.'),
      path, expires,
      secure: Boolean(raw.secure), httpOnly: Boolean(raw.httpOnly), sameSite,
    };
    const key = `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cookie);
  }
  if (!out.length) throw new ReadingError(ErrorCode.BAD_REQUEST, '没有可导入的有效登录 Cookie（可能已全部过期）');
  return out;
}

function lastReadableTitle(chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return '';
  for (let i = chapters.length - 1; i >= 0; i--) {
    if (chapters[i] && !chapters[i].isVolume && chapters[i].title) return String(chapters[i].title);
  }
  return String(chapters[chapters.length - 1]?.title || '');
}

function parseSourceList(payload) {
  if (payload === undefined || payload === null) throw new ReadingError(ErrorCode.INVALID_SOURCE, '导入内容为空');
  let raw = payload;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) throw new ReadingError(ErrorCode.INVALID_SOURCE, '导入内容为空');
    if (Buffer.byteLength(s, 'utf8') > MAX_IMPORT_BYTES) throw new ReadingError(ErrorCode.IMPORT_TOO_LARGE, '导入内容超过 8 MB 上限');
    try { raw = JSON.parse(s); } catch { throw new ReadingError(ErrorCode.INVALID_SOURCE, '导入内容不是合法的 JSON'); }
  } else {
    let serialized;
    try { serialized = JSON.stringify(raw); } catch { throw new ReadingError(ErrorCode.INVALID_SOURCE, '导入内容无法序列化'); }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_IMPORT_BYTES) throw new ReadingError(ErrorCode.IMPORT_TOO_LARGE, '导入内容超过 8 MB 上限');
  }
  let list;
  if (Array.isArray(raw)) list = raw;
  else if (raw && typeof raw === 'object') {
    if (raw.bookSourceUrl) list = [raw];
    else {
      const candidate = [raw.bookSources, raw.sources, raw.bookSource, raw.data, raw.items, raw.list].find(Array.isArray);
      if (candidate) list = candidate;
      else if (raw.data && typeof raw.data === 'object' && raw.data.bookSourceUrl) list = [raw.data];
      else if (raw.sources && typeof raw.sources === 'object' && raw.sources.bookSourceUrl) list = [raw.sources];
      else throw new ReadingError(ErrorCode.INVALID_SOURCE, '未在 JSON 中找到书源数组或书源对象');
    }
  } else throw new ReadingError(ErrorCode.INVALID_SOURCE, '书源导入需要 JSON 对象或数组');
  if (!list.length) throw new ReadingError(ErrorCode.INVALID_SOURCE, '书源列表为空');
  if (list.length > MAX_SOURCE_COUNT) throw new ReadingError(ErrorCode.IMPORT_TOO_LARGE, `一次最多导入 ${MAX_SOURCE_COUNT} 个书源`);
  return list;
}

export class ReadingService {
  constructor({ dataDir, network = null, desktopBridge = null, pluginRoot = null } = {}) {
    if (!dataDir) throw new Error('ReadingService requires dataDir');
    this.store = new ReadingStore(dataDir);
    this.pluginRoot = pluginRoot ? path.resolve(pluginRoot) : DEFAULT_PLUGIN_ROOT;
    this.evolver = new EvolutionManager({ pluginRoot: this.pluginRoot, dataDir });
    this.network = network || new HttpFetcher();
    // desktopBridge === false disables the bridge explicitly (used by tests
    // that want a guaranteed unavailable environment).
    this.bridge = desktopBridge === false ? null : (desktopBridge || new DesktopBridgeClient({ dataDir }));
    this.currentBookId = '';
    this.initialized = false;
    this._initPromise = null;
    this.bookSnapshots = new Map();
    this.aiRuntime = null;
  }

  async init() {
    if (this.initialized) return this;
    if (!this._initPromise) {
      this._initPromise = (async () => {
        await this.store.init();
        await this.evolver.init();
        this._configureNetwork();
        const current = String(this.store.getKv('__ui__', 'current-book', '') || '');
        this.currentBookId = current && this.store.getShelf(current) ? current : '';
        this.initialized = true;
        return this;
      })().catch((error) => { this._initPromise = null; throw error; });
    }
    return this._initPromise;
  }

  setBridge(bridge) {
    this.bridge = bridge || null;
  }

  // ---- plugin-private AI assistant ----
  setAiRuntime(runtime) {
    this.aiRuntime = runtime || null;
  }

  aiStatus() {
    return aiStatus(this.aiRuntime, this);
  }

  async aiChat(payload = {}, opts = {}) {
    await this.init();
    validateAiMessages(payload && payload.messages);
    return runAssistant(this, this.aiRuntime, payload, opts);
  }

  // ---- plugin self-evolution: appearance, custom tools, controlled editing ----
  getAppearance() {
    return this._settings().appearance || {};
  }

  async updateAppearance(patch = {}) {
    await this.init();
    const next = normalizeAppearance(patch, { base: this.getAppearance() });
    await this.store.updateSettings({ appearance: next });
    return next;
  }

  async resetAppearance() {
    await this.init();
    await this.store.updateSettings({ appearance: {} });
    return {};
  }

  evolutionState() {
    const s = this._settings();
    return {
      appearance: { ...(s.appearance || {}) },
      reader: { theme: s.theme, fontPx: s.fontPx, lineHeight: s.lineHeight },
      customTools: this.evolver.getTools().map((t) => t.name),
    };
  }

  listEvolvedTools() {
    return this.evolver.getTools();
  }

  evolvedToolSchemas() {
    return this.evolver.toolSchemas();
  }

  async callEvolvedTool(name, args) {
    await this.init();
    return this.evolver.callTool(name, args, this);
  }

  async applyEvolutionEffects(effects = []) {
    const current = this.getAppearance();
    let nextAppearance = { ...current };
    let appearanceChanged = false;
    const readerPatch = {};
    const applied = [];
    for (const effect of Array.isArray(effects) ? effects : []) {
      if (!effect || typeof effect !== 'object' || Array.isArray(effect)) {
        throw new ReadingError(ErrorCode.BAD_REQUEST, '自定义工具返回了无效的 effect');
      }
      if (effect.type === 'appearance.set') {
        nextAppearance = normalizeAppearance(effect.patch, { base: nextAppearance });
        appearanceChanged = true;
        applied.push({ type: 'appearance.set', fields: Object.keys(effect.patch || {}) });
      } else if (effect.type === 'appearance.reset') {
        nextAppearance = {};
        appearanceChanged = true;
        applied.push({ type: 'appearance.reset' });
      } else if (effect.type === 'settings.update') {
        const patch = validateReaderPatch(effect.patch || {});
        Object.assign(readerPatch, patch);
        applied.push({ type: 'settings.update', fields: Object.keys(patch) });
      } else {
        throw new ReadingError(ErrorCode.BAD_REQUEST, `自定义工具包含不允许的 effect：${String(effect.type || '')}`);
      }
    }
    const patch = { ...readerPatch };
    if (appearanceChanged) patch.appearance = nextAppearance;
    if (Object.keys(patch).length) await this.store.updateSettings(patch);
    return applied;
  }

  _settings() {
    return this.store.getSettings();
  }

  _configureNetwork() {
    const s = this._settings();
    this.network.configure({
      allowPrivateHosts: Boolean(s.allowPrivateHosts),
      maxConcurrentRequests: clampInt(s.maxConcurrentRequests, 1, 32, 12),
      requestTimeoutMs: clampInt(s.requestTimeoutMs, 1000, 60000, 20000),
    });
  }

  _bridgeStatus() {
    const s = this._settings();
    let detail = null;
    try { detail = this.bridge && typeof this.bridge.status === 'function' ? this.bridge.status() : null; } catch { detail = null; }
    const available = Boolean(detail?.available);
    return {
      available,
      enabled: Boolean(s.browserBridge?.enabled) && available,
      configured: Boolean(s.browserBridge?.enabled),
      platform: detail?.platform || 'web',
      version: detail?.version || '',
      message: available ? '' : (detail?.message || '桌面内嵌浏览器桥仅在 DSH Desktop 中可用'),
    };
  }

  // Returns a bound fetch adapter only while the user has enabled WebView
  // rules AND the desktop bridge is actually reachable. All source stages use
  // this same adapter so an enabled browser-backed source stays on one
  // persistent, logged-in partition from search through chapter reads.
  _browserFetch() {
    if (!this._bridgeStatus().enabled) return null;
    const bridge = this.bridge;
    if (!bridge || typeof bridge.browserFetch !== 'function') return null;
    return (spec, source, opts) => bridge.browserFetch(spec, source, opts);
  }

  _describeSource(source) {
    return { ...describeSource(source, this._settings()), detail: undefined };
  }

  // Search results carry title/author/intro that source detail pages often omit.
  // Remember a bounded set so Agent tool calls can use just bookRef/bookId without
  // having to echo a snapshot object back through the model.
  _rememberBooks(books) {
    for (const book of books || []) {
      if (!book?.sourceId || !book?.bookUrl) continue;
      const id = book.bookId || bookIdFor(book.sourceId, book.bookUrl);
      const snapshot = compactBook({ ...book, bookId: id });
      this.bookSnapshots.delete(id);
      this.bookSnapshots.set(id, snapshot);
    }
    while (this.bookSnapshots.size > 300) {
      this.bookSnapshots.delete(this.bookSnapshots.keys().next().value);
    }
  }

  _rememberedBook(bookId) {
    return this.bookSnapshots.get(bookId) || null;
  }

  async bootstrap() {
    await this.init();
    const settings = this._settings();
    const sources = this.store.sources.map((s) => this._describeSource(s));
    const shelf = this.listShelf();
    return {
      settings,
      sources,
      shelf,
      currentBookId: this.currentBookId,
      desktop: this._bridgeStatus(),
      limits: { maxImportBytes: MAX_IMPORT_BYTES, maxSources: MAX_SOURCE_COUNT, toolTextLimit: TOOL_TEXT_LIMIT },
    };
  }

  // ---- settings ----
  async updateSettings(patch = {}) {
    await this.init();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ReadingError(ErrorCode.BAD_REQUEST, '设置必须是对象');
    const next = {};
    const ints = {
      fontPx: [14, 34], maxSearchSources: [1, 30], searchTimeoutMs: [3000, 60000],
      requestTimeoutMs: [1000, 60000], maxConcurrentRequests: [1, 32], contentCacheMaxEntries: [20, 2000],
    };
    for (const [key, [lo, hi]] of Object.entries(ints)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) {
        const n = Number(patch[key]);
        if (!Number.isFinite(n)) throw new ReadingError(ErrorCode.BAD_REQUEST, `设置 ${key} 必须是数字`);
        next[key] = Math.max(lo, Math.min(hi, Math.trunc(n)));
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'lineHeight')) {
      const n = Number(patch.lineHeight);
      if (!Number.isFinite(n)) throw new ReadingError(ErrorCode.BAD_REQUEST, '行距必须是数字');
      next.lineHeight = Math.max(1.4, Math.min(2.6, Math.round(n * 100) / 100));
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'theme')) {
      if (!['paper', 'sepia', 'green', 'dark'].includes(patch.theme)) throw new ReadingError(ErrorCode.BAD_REQUEST, '未知的阅读主题');
      next.theme = patch.theme;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'appearance')) {
      if (!patch.appearance || typeof patch.appearance !== 'object' || Array.isArray(patch.appearance)) {
        throw new ReadingError(ErrorCode.BAD_REQUEST, 'appearance 必须是对象');
      }
      next.appearance = normalizeAppearance(patch.appearance, { replace: true });
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'allowPrivateHosts')) {
      if (typeof patch.allowPrivateHosts !== 'boolean') throw new ReadingError(ErrorCode.BAD_REQUEST, 'allowPrivateHosts 必须是布尔值');
      next.allowPrivateHosts = patch.allowPrivateHosts;
    }
    if (patch.browserBridge && typeof patch.browserBridge === 'object') {
      const bb = {};
      if (Object.prototype.hasOwnProperty.call(patch.browserBridge, 'enabled')) {
        if (typeof patch.browserBridge.enabled !== 'boolean') throw new ReadingError(ErrorCode.BAD_REQUEST, 'browserBridge.enabled 必须是布尔值');
        if (patch.browserBridge.enabled && !this._bridgeStatus().available) {
          throw new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, '当前环境没有可用的 DSH Desktop 内嵌浏览器桥，无法开启浏览器规则');
        }
        bb.enabled = patch.browserBridge.enabled;
      }
      if (Object.keys(bb).length) next.browserBridge = bb;
    }
    if (!Object.keys(next).length) return this._settings();
    const saved = await this.store.updateSettings(next);
    this._configureNetwork();
    if (this.currentBookId && !this.store.getShelf(this.currentBookId)) this.currentBookId = '';
    return saved;
  }

  // ---- sources ----
  async importSources(payload, { mode = 'skip', sourceLabel = '' } = {}) {
    await this.init();
    if (!['skip', 'overwrite'].includes(mode)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'mode 只能是 skip 或 overwrite');
    const list = parseSourceList(payload);
    const now = nowIso();
    const results = [];
    const stats = { added: 0, updated: 0, skipped: 0, failed: 0 };
    for (let index = 0; index < list.length; index++) {
      const raw = list[index];
      try {
        const url = typeof raw?.bookSourceUrl === 'string' ? raw.bookSourceUrl.trim() : '';
        const existing = url ? (this.store.getSourceByUrl(url) || this.store.getSource('src_' + shortHash(url, 16))) : null;
        if (existing && mode === 'skip') {
          stats.skipped++;
          results.push({ index, ok: true, action: 'skipped', sourceId: existing.id, sourceName: existing.sourceName });
          continue;
        }
        const record = normalizeSource(raw, { now, existing });
        if (existing) {
          const idx = this.store.sources.findIndex((s) => s.id === record.id);
          if (idx >= 0) this.store.sources[idx] = record; else this.store.sources.push(record);
          stats.updated++;
          results.push({ index, ok: true, action: 'updated', sourceId: record.id, sourceName: record.sourceName });
        } else {
          this.store.sources.push(record);
          stats.added++;
          results.push({ index, ok: true, action: 'added', sourceId: record.id, sourceName: record.sourceName });
        }
      } catch (error) {
        const pub = toPublicError(error);
        stats.failed++;
        results.push({ index, ok: false, action: 'failed', error: pub, sourceName: text(raw?.bookSourceName || '', 120) });
      }
    }
    if (stats.added || stats.updated) await this.store.setSources(this.store.sources);
    return {
      mode, sourceLabel: text(sourceLabel, 300), total: list.length, ...stats, results,
      sources: this.store.sources.map((s) => this._describeSource(s)),
    };
  }

  async importSourceUrl(url, { mode = 'skip' } = {}) {
    await this.init();
    const target = String(url || '').trim();
    if (!isHttpUrl(target)) throw new ReadingError(ErrorCode.INVALID_URL, '书源链接必须是 http/https 地址');
    if (target.length > 4096) throw new ReadingError(ErrorCode.INVALID_URL, '书源链接过长');
    let response;
    try {
      response = await this.network.request(target, {
        timeoutMs: 30000, maxBytes: MAX_IMPORT_BYTES,
        headers: { Accept: 'application/json,text/plain,*/*', 'User-Agent': 'uselessplugin-reading/0.1 (+DSH)' },
        sourceId: 'import-url',
      });
    } catch (error) {
      if (error instanceof ReadingError && (error.code === ErrorCode.NETWORK || error.code === ErrorCode.TIMEOUT)) {
        throw new ReadingError(error.code, `下载书源链接失败（已自动重试）：${error.message}`);
      }
      throw error;
    }
    if (!response.ok) throw new ReadingError(ErrorCode.HTTP_ERROR, `书源链接返回 HTTP ${response.status}`);
    let parsed;
    try { parsed = JSON.parse(response.body); } catch {
      const looksChallenge = /cloudflare|just a moment|challenge-platform|验证码|人机验证/i.test(response.body || '');
      throw new ReadingError(ErrorCode.INVALID_SOURCE, looksChallenge
        ? '链接返回的是需要浏览器验证的页面，而不是书源代码。请先在浏览器完成验证并下载 JSON 文件，再用“选择文件”导入；本插件不会绕过验证。'
        : '链接返回的不是书源 JSON。请确认这是原始书源文件地址，或改为下载后粘贴/导入文件。');
    }
    const imported = await this.importSources(parsed, { mode, sourceLabel: target });
    return { ...imported, sourceUrl: target };
  }

  async getSourceDetail(id) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    return {
      ...this._describeSource(source),
      rawJson: source.rawJson,
      rawText: source.rawText,
      rawTruncated: false,
      scriptPreview: sourceHasScript(source) ? source.rawText : '',
      ruleSummary: {
        searchUrl: source.searchUrl,
        exploreUrl: source.exploreUrl,
        jsLibLength: (source.jsLib || '').length,
        search: source.rules?.search || {},
        bookInfo: source.rules?.bookInfo || {},
        toc: source.rules?.toc || {},
        content: source.rules?.content || {},
      },
    };
  }

  async setSourceTrust(id, trusted) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    source.scriptTrusted = Boolean(trusted);
    source.trustedHash = trusted ? source.scriptHash : '';
    source.trustedAt = trusted ? nowIso() : null;
    source.lastTestAt = null;
    source.lastTestResult = null;
    await this.store.upsertSource(source);
    return this._describeSource(source);
  }

  async updateSource(id, patch = {}) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
      if (typeof patch.enabled !== 'boolean') throw new ReadingError(ErrorCode.BAD_REQUEST, 'enabled 必须是布尔值');
      source.enabled = patch.enabled;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'sourceGroup')) {
      source.sourceGroup = text(patch.sourceGroup, 100);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'sourceName')) {
      const name = text(patch.sourceName, 200);
      if (!name) throw new ReadingError(ErrorCode.BAD_REQUEST, '书源名称不能为空');
      source.sourceName = name;
    }
    source.updatedAt = nowIso();
    await this.store.upsertSource(source);
    return this._describeSource(source);
  }

  async deleteSource(id) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    const bound = this.store.shelf.filter((item) => item.sourceId === source.id);
    if (bound.length) {
      throw new ReadingError(ErrorCode.CONFLICT, `书架中还有 ${bound.length} 本书绑定到该书源，请先移除这些书再删除书源`, { books: bound.map((b) => ({ bookId: b.bookId, name: b.name })) });
    }
    await this.store.removeSource(source.id);
    try { await this.bridge?.clearPartition?.(source.id); } catch { /* best-effort */ }
    return { deleted: true, sourceId: source.id };
  }

  async exportSources() {
    await this.init();
    return { exportedAt: nowIso(), sources: this.store.sources.map((s) => s.rawJson) };
  }

  async testSource(id, keyword = DEFAULT_TEST_KEYWORD) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    const key = text(keyword, 100) || DEFAULT_TEST_KEYWORD;
    const started = Date.now();
    let result;
    try {
      const r = await this._searchOne(source, key, 1, 3);
      if (r.ok) result = {
        ok: true, keyword: key, count: r.books.length,
        sample: r.books.slice(0, 3).map((b) => ({ name: b.name, author: b.author, bookRef: b.bookRef })),
        readRestricted: Boolean(r.readRestricted), restriction: r.restriction || '',
        durationMs: Date.now() - started,
      };
      else result = { ok: false, keyword: key, error: r.error, durationMs: Date.now() - started };
    } catch (error) {
      result = { ok: false, keyword: key, error: toPublicError(error), durationMs: Date.now() - started };
    }
    source.lastTestAt = nowIso();
    source.lastTestResult = result;
    await this.store.upsertSource(source);
    return { source: this._describeSource(source), result };
  }

  async clearSourceSession(id) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    await Promise.all([this.store.clearCookies(source.id), this.store.clearSourceVars(source.id)]);
    try { await this.bridge?.clearPartition?.(source.id); } catch { /* best-effort */ }
    source.browserSession = null;
    source.updatedAt = nowIso();
    await this.store.upsertSource(source);
    return { cleared: true, sourceId: source.id, session: null, source: this._describeSource(source) };
  }

  // Called by the reading panel after the user explicitly confirms "导入会话"
  // on a page they logged into themselves. The Agent tools have no wrapper for
  // this and no path to export cookies from a browser partition.
  async importSourceSession(id, cookies) {
    await this.init();
    const source = this.store.getSource(String(id || ''));
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '找不到该书源');
    const normalized = normalizeImportedCookies(cookies);
    const jar = this.store.getCookieJar(source.id);
    const merged = new Map();
    const keyOf = (c) => `${c.name}\u0000${c.domain}\u0000${c.path}`;
    for (const c of jar) if (c && typeof c === 'object') merged.set(keyOf(c), c);
    for (const c of normalized) merged.set(keyOf(c), c);
    const finalJar = [...merged.values()];
    // Keep the jar bounded. Imported cookies were appended last, so trimming
    // the oldest entries never drops part of the freshly confirmed session.
    const boundedJar = finalJar.length > SESSION_MAX_COOKIES ? finalJar.slice(-SESSION_MAX_COOKIES) : finalJar;
    await this.store.setCookieJar(source.id, boundedJar);
    const expiries = normalized.map((c) => c.expires).filter((n) => Number.isFinite(n));
    const session = {
      importedAt: nowIso(),
      importedBy: 'user',
      cookieCount: normalized.length,
      domains: [...new Set(normalized.map((c) => c.domain))].slice(0, 20),
      // Earliest expiry means "the session needs refreshing by then at latest".
      expiresAt: expiries.length ? new Date(Math.min(...expiries)).toISOString() : null,
    };
    source.browserSession = session;
    source.updatedAt = nowIso();
    await this.store.upsertSource(source);
    return { session, source: this._describeSource(source), cookieCount: normalized.length };
  }

  // ---- search ----
  _selectSearchSources({ sourceIds, categories = [] } = {}) {
    const all = this.store.sources;
    if (Array.isArray(sourceIds) && sourceIds.length) {
      const selected = [];
      for (const id of [...new Set(sourceIds.map(String))]) {
        const s = all.find((x) => x.id === id);
        if (!s) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, `找不到书源：${id}`);
        selected.push(s);
      }
      return selected;
    }
    const settings = this._settings();
    const views = all.filter((s) => s.enabled !== false).map((s) => ({ source: s, info: describeSource(s, settings) }));
    const candidates = views.filter(({ info }) => info.capabilities.searchable && !info.capabilities.navigationOnly);
    const score = (s, caps) => {
      let n = 0;
      if (!sourceHasScript(s) || (s.scriptTrusted && s.trustedHash === s.scriptHash)) n += 8;
      if (!caps.needsBrowser) n += 4;
      if (!caps.missingApis?.length) n += 2;
      if (!caps.incomplete) n += 1;
      return n;
    };
    const categoryFilter = Array.isArray(categories) ? categories : [];
    const matched = categoryFilter.length
      ? candidates.filter(({ source }) => sourceMatchesAnyCategory(source, categoryFilter))
      : candidates;
    if (categoryFilter.length && !matched.length) {
      const available = countSourceCategories(candidates.map(({ source }) => source)).slice(0, 12).map((x) => x.name);
      throw new ReadingError(
        ErrorCode.SOURCE_NOT_FOUND,
        `分类“${categoryFilter.join('、')}”下没有可搜索的已启用书源` + (available.length ? `。可选分类：${available.join('、')}` : ''),
      );
    }
    return matched.slice()
      .sort((a, b) => score(b.source, b.info.capabilities) - score(a.source, a.info.capabilities))
      .map(({ source }) => source);
  }

  async _searchOne(source, keyword, page, limit, signal) {
    const started = Date.now();
    const warnings = [];
    const settings = this._settings();
    const restricted = !isSourceTrusted(source);
    const restriction = restricted ? UNTRUSTED_SEARCH_RESTRICTION : '';
    const sourceFlags = { scriptTrusted: !restricted, readRestricted: restricted, restriction };
    const sourceType = Number(source.sourceType || 0) || 0;
    const controller = new AbortController();
    let releaseAbort = null;
    const aborted = new Promise((resolve) => { releaseAbort = resolve; });
    const onAbort = () => {
      try { controller.abort(); } catch { /* ignore */ }
      releaseAbort(null);
    };
    if (signal) {
      if (signal.aborted) return null;
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timeoutMs = clampInt(settings.searchTimeoutMs, 3000, 60000, 18000);
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ReadingError(ErrorCode.TIMEOUT, `搜索“${source.sourceName}”超过 ${timeoutMs}ms`));
      }, timeoutMs);
    });
    try {
      const result = await Promise.race([
        searchSource(source, this.store, this.network, settings, keyword, {
          page, signal: controller.signal, maxResults: limit,
          browserFetch: this._browserFetch(),
          allowUntrustedScript: true,
          onWarning: (w) => { if (w?.message) warnings.push({ code: w.code, message: w.message }); },
        }),
        timeout,
        aborted,
      ]);
      if (result === null || signal?.aborted) return null;
      const books = result.books.slice(0, limit).map((b) => ({
        ...compactBook(b), origin: b.origin || '', readRestricted: restricted,
      }));
      this._rememberBooks(books);
      const uniqWarnings = [...new Map(warnings.map((w) => [w.message, w])).values()].slice(0, 8);
      return {
        sourceId: source.id, sourceName: source.sourceName, sourceType, ...sourceFlags,
        ok: true, books, warnings: uniqWarnings, error: null, durationMs: Date.now() - started,
      };
    } catch (error) {
      if (signal?.aborted) return null;
      return {
        sourceId: source.id, sourceName: source.sourceName, sourceType, ...sourceFlags,
        ok: false, books: [], warnings: warnings.slice(0, 8), error: toPublicError(error),
        durationMs: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  prepareSearch(keyword, { sourceIds, categories, page = 1, limit = 20 } = {}) {
    const key = String(keyword ?? '').trim();
    if (!key) throw new ReadingError(ErrorCode.BAD_REQUEST, '搜索关键词不能为空');
    if (key.length > 100) throw new ReadingError(ErrorCode.BAD_REQUEST, '搜索关键词过长（最多 100 字）');
    const pg = clampInt(page, 1, 500, 1);
    const lim = clampInt(limit, 1, 30, 20);
    const categoryFilter = normalizeCategoryFilter(categories);
    const explicit = Array.isArray(sourceIds) && sourceIds.length > 0;
    if (explicit && categoryFilter.length) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, 'sourceIds 和 categories 不能同时指定');
    }
    const selected = this._selectSearchSources({ sourceIds, categories: categoryFilter });
    if (!selected.length) {
      throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '没有可搜索的书源。请先导入并启用包含搜索地址与搜索规则的书源。');
    }
    const activeSources = this.store.sources.filter((s) => s.enabled !== false).length;
    const sourceSelection = explicit ? 'explicit' : categoryFilter.length ? 'category' : 'auto';
    return {
      keyword: key, page: pg, limit: lim, sourceSelection, categories: categoryFilter,
      activeSources, selected,
    };
  }

  async search(keyword, options = {}) {
    await this.init();
    return this.runSearch(this.prepareSearch(keyword, options));
  }

  async searchStream(keyword, options, onEvent, signal) {
    await this.init();
    return this.runSearch(this.prepareSearch(keyword, options), onEvent, signal);
  }

  async runSearch(prepared, onEvent, signal) {
    const {
      keyword: key, page: pg, limit: lim, sourceSelection,
      categories: categoryFilter = [], selected, activeSources,
    } = prepared;
    const searchedSources = selected.length;
    const emit = (event) => {
      if (typeof onEvent !== 'function' || signal?.aborted) return;
      try { onEvent(event); } catch { /* the consumer went away */ }
    };
    emit({ type: 'start', keyword: key, page: pg, limit: lim, sourceSelection, categories: categoryFilter, activeSources, searchedSources, total: 0 });
    // Keep every searchable source in the run, but bound the number of
    // simultaneous searches so hundreds of sources do not all start their
    // timeout timers and QuickJS workers at once.
    const groups = new Array(selected.length);
    const concurrency = Math.max(1, Math.min(searchedSources, clampInt(this._settings().maxConcurrentRequests, 1, 32, 12)));
    let nextIndex = 0;
    let completed = 0;
    let total = 0;
    const worker = async () => {
      while (!signal?.aborted) {
        const index = nextIndex++;
        if (index >= searchedSources) return;
        const group = await this._searchOne(selected[index], key, pg, lim, signal);
        if (!group || signal?.aborted) return;
        groups[index] = group;
        completed += 1;
        total += group.books.length;
        emit({ type: 'group', index, group, completed, total, searchedSources });
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const orderedGroups = [];
    for (const group of groups) if (group) orderedGroups.push(group);
    const books = [];
    for (const group of orderedGroups) for (const book of group.books) books.push({ ...book, sourceOk: group.ok, sourceReadRestricted: Boolean(group.readRestricted) });
    const result = {
      keyword: key, page: pg, limit: lim, sourceSelection, categories: categoryFilter,
      activeSources, searchedSources, total: books.length, groups: orderedGroups, books,
    };
    if (signal?.aborted) return { ...result, aborted: true };
    emit({ type: 'done', result });
    return result;
  }

  // ---- book / toc / content ----
  async _resolveTarget(input = {}) {
    const arg = input && typeof input === 'object' ? input : {};
    let sourceId = '';
    let bookUrl = '';
    let shelfItem = null;
    if (typeof arg.bookRef === 'string' && arg.bookRef) {
      const decoded = decodeBookRef(arg.bookRef);
      sourceId = decoded.sourceId; bookUrl = decoded.bookUrl;
      shelfItem = this.store.getShelf(bookIdFor(sourceId, bookUrl));
    } else if (typeof arg.bookId === 'string' && arg.bookId) {
      shelfItem = this.store.getShelf(arg.bookId);
      if (!shelfItem) throw new ReadingError(ErrorCode.NOT_FOUND, '书架中找不到这本书');
      sourceId = shelfItem.sourceId; bookUrl = shelfItem.bookUrl;
    } else if (typeof arg.sourceId === 'string' && arg.sourceId && typeof arg.bookUrl === 'string' && arg.bookUrl) {
      sourceId = arg.sourceId; bookUrl = arg.bookUrl;
      shelfItem = this.store.getShelf(bookIdFor(sourceId, bookUrl));
    } else if (!arg.bookRef && !arg.bookId) {
      if (!this.currentBookId) throw new ReadingError(ErrorCode.BAD_REQUEST, '未指定书籍，且当前没有正在阅读的书');
      return this._resolveTarget({ bookId: this.currentBookId });
    } else {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '需要提供 bookRef 或 bookId');
    }
    if (!isHttpUrl(bookUrl)) throw new ReadingError(ErrorCode.INVALID_URL, '书籍地址无效');
    const source = this.store.getSource(sourceId);
    if (!source) throw new ReadingError(ErrorCode.SOURCE_NOT_FOUND, '该书所属的书源已被删除');
    ensureSourceTrusted(source);
    const bookId = shelfItem?.bookId || bookIdFor(sourceId, bookUrl);
    const ref = encodeBookRef(sourceId, bookUrl);
    return {
      source, shelfItem, fromShelf: Boolean(shelfItem), bookId, bookRef: ref, sourceId, sourceName: source.sourceName,
      sourceType: Number(source.sourceType || 0) || 0,
      bookUrl, tocUrl: shelfItem?.tocUrl || '', name: shelfItem?.name || '', author: shelfItem?.author || '',
      coverUrl: shelfItem?.coverUrl || '', intro: shelfItem?.intro || '', kind: shelfItem?.kind || '',
      wordCount: shelfItem?.wordCount || '', lastChapter: shelfItem?.lastChapter || '',
    };
  }

  async _targetWithInfo(target) {
    if (target.fromShelf && target.tocUrl) return target;
    const remembered = this._rememberedBook(target.bookId) || {};
    const fallback = { ...remembered };
    for (const key of ['name', 'author', 'tocUrl', 'coverUrl', 'intro', 'kind', 'wordCount', 'lastChapter']) {
      if (target[key]) fallback[key] = target[key];
    }
    if (!fallback.tocUrl) fallback.tocUrl = target.bookUrl;
    const info = await getBookInfo(target.source, this.store, this.network, this._settings(), target.bookUrl, {
      name: fallback.name, author: fallback.author, tocUrl: fallback.tocUrl,
      coverUrl: fallback.coverUrl, intro: fallback.intro, kind: fallback.kind, wordCount: fallback.wordCount, lastChapter: fallback.lastChapter,
    }, { browserFetch: this._browserFetch() });
    const infoBookId = bookIdFor(info.sourceId, info.bookUrl);
    const shelfItem = target.shelfItem || this.store.getShelf(infoBookId);
    return {
      ...target, shelfItem, fromShelf: Boolean(shelfItem), bookId: shelfItem?.bookId || infoBookId || target.bookId,
      sourceType: Number(info.sourceType || target.sourceType || 0) || 0,
      bookRef: info.bookRef || target.bookRef, name: info.name || target.name, author: info.author || target.author,
      tocUrl: info.tocUrl || target.tocUrl || info.bookUrl, coverUrl: info.coverUrl || target.coverUrl,
      intro: info.intro || target.intro, kind: info.kind || target.kind, wordCount: info.wordCount || target.wordCount,
      lastChapter: info.lastChapter || target.lastChapter, bookUrl: info.bookUrl || target.bookUrl,
    };
  }

  async getBook(input = {}) {
    await this.init();
    const target = await this._resolveTarget(input);
    const snapshot = input?.snapshot && typeof input.snapshot === 'object' ? input.snapshot : null;
    const fallback = target.shelfItem || snapshot || this._rememberedBook(target.bookId) || {};
    const info = await getBookInfo(target.source, this.store, this.network, this._settings(), target.bookUrl, fallback, { browserFetch: this._browserFetch() });
    const bookId = target.shelfItem?.bookId || info.bookId || bookIdFor(info.sourceId, info.bookUrl);
    const shelfItem = this.store.getShelf(bookId);
    const desc = this._describeSource(target.source);
    return {
      ...compactBook({ ...info, bookId }),
      bookRef: target.shelfItem?.bookRef || info.bookRef || encodeBookRef(info.sourceId, info.bookUrl),
      fetchedAt: info.fetchedAt,
      inShelf: Boolean(shelfItem),
      shelfItem: shelfView(shelfItem),
      sourceIssues: desc.issues,
      sourceEnabled: desc.enabled,
    };
  }

  async _getTocRecord(target, { refresh = false } = {}) {
    const info = await this._targetWithInfo(target);
    const settings = this._settings();
    const hash = info.source.scriptHash;
    const old = await this.store.getCachedToc(info.bookId, hash);
    if (!refresh && old && Array.isArray(old.chapters)) {
      return { record: { ...old, fromCache: true, stale: false, warning: null }, target: info };
    }
    try {
      const toc = await fetchToc(info.source, this.store, this.network, settings, {
        bookUrl: info.bookUrl, tocUrl: info.tocUrl || info.bookUrl, name: info.name,
      }, { maxPages: 20, browserFetch: this._browserFetch() });
      const chapters = toc.chapters.slice(0, MAX_CHAPTERS_RESPONSE).map((ch, i) => ({
        index: i, title: text(ch.title, 300), url: ch.url, volume: ch.volume || '', isVip: Boolean(ch.isVip),
        isPay: Boolean(ch.isPay), isVolume: Boolean(ch.isVolume),
      }));
      const latest = lastReadableTitle(chapters);
      const record = {
        bookId: info.bookId, sourceId: info.sourceId, sourceHash: hash, tocUrl: toc.tocUrl || info.tocUrl || info.bookUrl,
        pages: toc.pages || 1, chapters, chapterCount: chapters.length, latestChapterTitle: latest,
        fetchedAt: toc.fetchedAt || nowIso(), cachedAt: nowIso(), hasUpdate: false, previousLatestChapterTitle: '',
        truncatedChapters: (toc.chapters?.length || chapters.length) > chapters.length,
      };
      if (old && Array.isArray(old.chapters) && old.chapters.length) {
        const oldLatest = old.latestChapterTitle || lastReadableTitle(old.chapters);
        const changed = oldLatest !== latest || (old.chapterCount ?? old.chapters.length) !== chapters.length;
        record.hasUpdate = changed;
        record.previousLatestChapterTitle = oldLatest;
      }
      await this.store.setCachedToc(info.bookId, record);
      await this._syncShelfAfterToc(info.bookId, record, Boolean(old?.chapters?.length));
      return { record: { ...record, fromCache: false, stale: false, warning: null }, target: info };
    } catch (error) {
      if (old && Array.isArray(old.chapters)) {
        return {
          record: { ...old, fromCache: true, stale: true, warning: toPublicError(error), hasUpdate: Boolean(old.hasUpdate) },
          target: info,
        };
      }
      throw error;
    }
  }

  async _syncShelfAfterToc(bookId, record, hadOld) {
    const item = this.store.getShelf(bookId);
    if (!item) return;
    const changed = hadOld && (item.chapterCount !== record.chapterCount || (item.latestChapterTitle || '') !== record.latestChapterTitle);
    item.chapterCount = record.chapterCount;
    item.latestChapterTitle = record.latestChapterTitle;
    item.lastTocRefreshAt = nowIso();
    if (changed || record.hasUpdate) item.hasUpdate = true;
    if (item.tocUrl !== record.tocUrl && isHttpUrl(record.tocUrl)) item.tocUrl = record.tocUrl;
    await this.store.upsertShelf(item);
  }

  async getToc(input = {}) {
    await this.init();
    const { refresh = false } = input || {};
    const target = await this._resolveTarget(input);
    const sourceType = Number(target.source.sourceType || 0) || 0;
    if (sourceType === 3) {
      return {
        bookId: target.bookId, bookRef: target.bookRef, sourceId: target.sourceId, sourceName: target.sourceName,
        sourceType, name: target.name || '', author: target.author || '', bookUrl: target.bookUrl, tocUrl: target.tocUrl || target.bookUrl,
        chapterCount: 0, readableCount: 0, latestChapterTitle: '', hasUpdate: false, fromCache: false, stale: false,
        warning: { code: 'NON_READABLE_SOURCE', message: '文件/下载型书源没有在线阅读目录，请打开下载页面' },
        fetchedAt: null, pages: 0, truncatedChapters: false, chapters: [],
      };
    }
    const { record, target: info } = await this._getTocRecord(target, { refresh: Boolean(refresh) });
    const chapters = record.chapters || [];
    return {
      bookId: info.bookId, bookRef: info.bookRef, sourceId: info.sourceId, sourceName: info.sourceName, sourceType,
      name: info.name || record.name || '', author: info.author || '', bookUrl: info.bookUrl, tocUrl: record.tocUrl,
      chapterCount: chapters.length, readableCount: chapters.filter((c) => !c.isVolume).length,
      latestChapterTitle: record.latestChapterTitle || lastReadableTitle(chapters),
      hasUpdate: Boolean(record.hasUpdate), fromCache: Boolean(record.fromCache), stale: Boolean(record.stale),
      warning: record.warning || null, fetchedAt: record.fetchedAt || null, pages: record.pages || 1,
      truncatedChapters: Boolean(record.truncatedChapters), chapters,
    };
  }

  async readChapter(input = {}) {
    await this.init();
    const target = await this._resolveTarget(input);
    const { refresh } = input || {};
    const sourceType = Number(target.source.sourceType || 0) || 0;
    if (sourceType === 3) throw new ReadingError(ErrorCode.SOURCE_UNSUPPORTED, '文件/下载型书源没有在线章节，请打开下载页面获取资源');
    const { record: toc, target: info } = await this._getTocRecord(target, { refresh: Boolean(refresh) });
    const all = toc.chapters || [];
    if (!all.length) throw new ReadingError(ErrorCode.NO_TOC, '目录为空，无法阅读');
    const readable = all.filter((c) => !c.isVolume);
    if (!readable.length) throw new ReadingError(ErrorCode.NO_TOC, '目录中没有可阅读章节');
    const requestedUrl = typeof input?.chapterUrl === 'string' ? input.chapterUrl : '';
    let chapter = null;
    if (requestedUrl) {
      chapter = all.find((c) => c.url === requestedUrl && !c.isVolume);
      if (!chapter) throw new ReadingError(ErrorCode.NOT_FOUND, '目录中找不到该章节地址');
    } else {
      const explicit = input?.chapterIndex !== undefined && input?.chapterIndex !== null && input?.chapterIndex !== '';
      const rawIndex = explicit ? Number(input.chapterIndex) : Number(info.shelfItem?.progress?.chapterIndex ?? NaN);
      if (explicit && !Number.isFinite(rawIndex)) throw new ReadingError(ErrorCode.BAD_REQUEST, 'chapterIndex 必须是整数');
      const wanted = Number.isFinite(rawIndex) ? Math.trunc(rawIndex) : all.findIndex((c) => !c.isVolume);
      if (wanted < 0 || wanted >= all.length) throw new ReadingError(ErrorCode.NOT_FOUND, `章节序号超出目录范围（0–${all.length - 1}）`);
      if (!all[wanted].isVolume) chapter = all[wanted];
      else chapter = all.slice(wanted + 1).find((c) => !c.isVolume) || all.slice(0, wanted).reverse().find((c) => !c.isVolume) || null;
      if (!chapter) throw new ReadingError(ErrorCode.NO_TOC, '没有可阅读章节');
    }
    const position = readable.findIndex((c) => c.index === chapter.index);
    const prev = position > 0 ? readable[position - 1] : null;
    const next = position >= 0 && position < readable.length - 1 ? readable[position + 1] : null;
    const source = info.source;
    const sourceHash = source.scriptHash;
    const chapterKey = chapter.url || String(chapter.index);
    const cached = await this.store.getCachedContent(source.id, chapterKey, sourceHash);
    let content;
    let fromCache = false;
    let cachedAt = null;
    if (cached && Array.isArray(cached.paragraphs)) {
      content = { ...cached, images: Array.isArray(cached.images) ? cached.images : [], media: Array.isArray(cached.media) ? cached.media : [] };
      fromCache = true;
      cachedAt = cached.cachedAt || cached.fetchedAt || null;
    } else {
      const fresh = await getChapterContent(source, this.store, this.network, this._settings(), {
        book: { bookId: info.bookId, bookUrl: info.bookUrl, name: info.name, author: info.author },
        chapter: { index: chapter.index, title: chapter.title, url: chapter.url, isVip: chapter.isVip, isPay: chapter.isPay },
      }, { maxPages: 20, maxChars: 500000, browserFetch: this._browserFetch() });
      content = {
        paragraphs: Array.isArray(fresh.paragraphs) ? fresh.paragraphs : [],
        images: Array.isArray(fresh.images) ? fresh.images : [],
        media: Array.isArray(fresh.media) ? fresh.media : [],
        text: fresh.text || '', charCount: fresh.charCount || (fresh.text || '').length,
        truncated: Boolean(fresh.truncated), pages: fresh.pages || 1, fetchedAt: fresh.fetchedAt || nowIso(),
        cachedAt: nowIso(),
      };
      await this.store.setCachedContent(source.id, chapterKey, sourceHash, content);
    }
    const images = (content.images || []).map((img) => ({
      ...img,
      proxyUrl: isHttpUrl(img.url) ? `${API_PREFIX}/image?url=${encodeURIComponent(img.url)}&sourceId=${encodeURIComponent(source.id)}` : img.url,
    }));
    const media = (content.media || []).map((item) => ({
      ...item,
      proxyUrl: isHttpUrl(item.url) ? `${API_PREFIX}/media?url=${encodeURIComponent(item.url)}&sourceId=${encodeURIComponent(source.id)}` : item.url,
    }));
    return {
      bookId: info.bookId, bookRef: info.bookRef, name: info.name || '', author: info.author || '',
      sourceId: info.sourceId, sourceName: info.sourceName, sourceType, bookUrl: info.bookUrl,
      inShelf: Boolean(info.shelfItem), chapterIndex: chapter.index, chapterTitle: chapter.title,
      chapter: { index: chapter.index, title: chapter.title, url: chapter.url, isVip: Boolean(chapter.isVip), isPay: Boolean(chapter.isPay), volume: chapter.volume || '' },
      toc: {
        chapterCount: all.length, readableCount: readable.length, position,
        prevIndex: prev ? prev.index : null, nextIndex: next ? next.index : null,
        prevTitle: prev ? prev.title : '', nextTitle: next ? next.title : '',
      },
      content: {
        paragraphs: content.paragraphs, images, media, text: content.text, charCount: content.charCount,
        truncated: Boolean(content.truncated), pages: content.pages || 1, fetchedAt: content.fetchedAt || null,
      },
      fromCache, cachedAt, staleToc: Boolean(toc.stale), tocWarning: toc.warning || null,
      progress: info.shelfItem?.progress || null,
    };
  }

  // ---- shelf / progress ----
  listShelf() {
    return this.store.listShelf()
      .slice()
      .sort((a, b) => String(b.lastReadAt || b.addedAt || '').localeCompare(String(a.lastReadAt || a.addedAt || '')))
      .map(shelfView);
  }

  async addToShelf(input = {}) {
    await this.init();
    let target;
    const arg = input && typeof input === 'object' ? input : {};
    if (arg.bookId && !arg.bookRef) {
      const existing = this.store.getShelf(arg.bookId);
      if (!existing) throw new ReadingError(ErrorCode.NOT_FOUND, '书架中找不到这本书');
      return { added: false, alreadyInShelf: true, item: shelfView(existing), shelf: this.listShelf() };
    }
    target = await this._resolveTarget(arg);
    const existing = this.store.getShelf(target.bookId);
    if (existing) return { added: false, alreadyInShelf: true, item: shelfView(existing), shelf: this.listShelf() };
    const info = await getBookInfo(target.source, this.store, this.network, this._settings(), target.bookUrl, target.shelfItem || arg.snapshot || this._rememberedBook(target.bookId) || {}, { browserFetch: this._browserFetch() });
    const infoBookId = bookIdFor(info.sourceId, info.bookUrl);
    const duplicate = this.store.getShelf(infoBookId);
    if (duplicate) return { added: false, alreadyInShelf: true, item: shelfView(duplicate), shelf: this.listShelf() };
    const now = nowIso();
    const item = {
      bookId: duplicate?.bookId || infoBookId, bookRef: info.bookRef || encodeBookRef(info.sourceId, info.bookUrl), sourceId: info.sourceId,
      sourceName: info.sourceName, sourceType: Number(info.sourceType || target.sourceType || 0) || 0,
      bookUrl: info.bookUrl, tocUrl: info.tocUrl || info.bookUrl,
      name: text(info.name, 240), author: text(info.author, 160), coverUrl: info.coverUrl || '',
      intro: text(info.intro, 4000), kind: text(info.kind, 120), wordCount: text(info.wordCount, 64),
      lastChapter: text(info.lastChapter, 260), addedAt: now, lastReadAt: null, progress: null,
      chapterCount: null, latestChapterTitle: '', hasUpdate: false,
    };
    await this.store.upsertShelf(item);
    return { added: true, alreadyInShelf: false, item: shelfView(item), shelf: this.listShelf() };
  }

  async removeFromShelf(bookId) {
    await this.init();
    const id = String(bookId || '');
    if (!id) throw new ReadingError(ErrorCode.BAD_REQUEST, '缺少 bookId');
    const removed = await this.store.removeShelf(id);
    if (!removed) throw new ReadingError(ErrorCode.NOT_FOUND, '书架中找不到这本书');
    if (this.currentBookId === id) {
      this.currentBookId = '';
      await this.store.setKv('__ui__', 'current-book', '');
    }
    return { removed: true, bookId: id, shelf: this.listShelf() };
  }

  async setCurrentBook(bookId) {
    await this.init();
    const id = String(bookId || '');
    if (!this.store.getShelf(id)) return { currentBookId: this.currentBookId };
    this.currentBookId = id;
    await this.store.setKv('__ui__', 'current-book', id);
    return { currentBookId: id, shelf: this.listShelf() };
  }

  async saveProgress(bookId, patch = {}) {
    await this.init();
    const item = this.store.getShelf(String(bookId || ''));
    if (!item) throw new ReadingError(ErrorCode.NOT_FOUND, '只有书架中的书会保存阅读进度');
    const progress = { ...(item.progress || {}) };
    if (patch.chapterIndex !== undefined) {
      const n = Number(patch.chapterIndex);
      if (!Number.isFinite(n) || n < 0) throw new ReadingError(ErrorCode.BAD_REQUEST, 'chapterIndex 不合法');
      progress.chapterIndex = Math.trunc(n);
    }
    if (typeof patch.chapterTitle === 'string') progress.chapterTitle = text(patch.chapterTitle, 300);
    if (typeof patch.chapterUrl === 'string' && isHttpUrl(patch.chapterUrl)) progress.chapterUrl = patch.chapterUrl.slice(0, 4096);
    if (patch.offset !== undefined) {
      const n = Number(patch.offset);
      progress.offset = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    }
    if (patch.percent !== undefined) {
      const n = Number(patch.percent);
      progress.percent = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n * 100) / 100)) : 0;
    }
    progress.updatedAt = nowIso();
    const updated = await this.store.updateProgress(item.bookId, progress);
    return { item: shelfView(updated), currentBookId: this.currentBookId };
  }

  async refreshBook(bookId) {
    await this.init();
    const id = String(bookId || '');
    const item = this.store.getShelf(id);
    if (!item) throw new ReadingError(ErrorCode.NOT_FOUND, '书架中找不到这本书');
    const target = await this._resolveTarget({ bookId: id });
    const info = await getBookInfo(target.source, this.store, this.network, this._settings(), target.bookUrl, item, { browserFetch: this._browserFetch() });
    for (const key of ['name', 'author', 'coverUrl', 'intro', 'kind', 'wordCount', 'tocUrl', 'lastChapter']) {
      if (info[key]) item[key] = key === 'intro' ? text(info[key], 4000) : key === 'name' ? text(info[key], 240) : key === 'author' ? text(info[key], 160) : key === 'kind' ? text(info[key], 120) : key === 'lastChapter' ? text(info[key], 260) : info[key];
    }
    item.sourceType = Number(info.sourceType || item.sourceType || 0) || 0;
    await this.store.upsertShelf(item);
    const toc = await this.getToc({ bookId: id, refresh: true });
    const latest = this.store.getShelf(id);
    return { item: shelfView(latest), toc: { chapterCount: toc.chapterCount, latestChapterTitle: toc.latestChapterTitle, hasUpdate: toc.hasUpdate, fromCache: toc.fromCache, stale: toc.stale, warning: toc.warning }, shelf: this.listShelf() };
  }

  // ---- annotations ----
  listAnnotations({ bookId = '', chapterIndex = undefined } = {}) {
    const id = String(bookId || '').trim();
    if (chapterIndex !== undefined && chapterIndex !== null && chapterIndex !== '') {
      const idx = annotationInt(chapterIndex, 'chapterIndex', 0);
      return this.store.listAnnotations(id, idx);
    }
    return this.store.listAnnotations(id);
  }

  async createAnnotation(input = {}) {
    await this.init();
    const arg = input && typeof input === 'object' ? input : {};
    const bookId = String(arg.bookId || '').trim();
    if (!bookId) throw new ReadingError(ErrorCode.BAD_REQUEST, '缺少 bookId');
    if (bookId.length > 512) throw new ReadingError(ErrorCode.BAD_REQUEST, 'bookId 过长');
    const chapterIndex = annotationInt(arg.chapterIndex, 'chapterIndex', 0);
    const quote = annotationText(arg.quote, ANNOTATION_MAX_QUOTE).trim();
    if (!quote) throw new ReadingError(ErrorCode.BAD_REQUEST, '批注摘录不能为空');
    const startParagraph = annotationInt(arg.startParagraph, 'startParagraph', 0);
    const endParagraph = annotationInt(arg.endParagraph, 'endParagraph', 0);
    const startOffset = annotationInt(arg.startOffset, 'startOffset', 0);
    const endOffset = annotationInt(arg.endOffset, 'endOffset', 0);
    if (endParagraph < startParagraph) throw new ReadingError(ErrorCode.BAD_REQUEST, '批注结束段落不能早于起始段落');
    if (endParagraph === startParagraph && endOffset <= startOffset) {
      throw new ReadingError(ErrorCode.BAD_REQUEST, '批注结束位置必须晚于起始位置');
    }
    const now = nowIso();
    const record = {
      id: `ann_${randomUUID()}`,
      bookId,
      chapterIndex,
      chapterTitle: text(arg.chapterTitle, 300),
      quote,
      note: annotationText(arg.note, ANNOTATION_MAX_NOTE).trim(),
      color: ANNOTATION_COLORS.has(String(arg.color || '')) ? String(arg.color) : 'yellow',
      startParagraph,
      startOffset,
      endParagraph,
      endOffset,
      createdAt: now,
      updatedAt: now,
    };
    return this.store.upsertAnnotation(record);
  }

  async updateAnnotation(id, patch = {}) {
    await this.init();
    const key = String(id || '').trim();
    if (!key || key.length > 200) throw new ReadingError(ErrorCode.BAD_REQUEST, '批注 id 不合法');
    const existing = this.store.getAnnotation(key);
    if (!existing) throw new ReadingError(ErrorCode.NOT_FOUND, '找不到这条批注');
    const arg = patch && typeof patch === 'object' ? patch : {};
    if (arg.note !== undefined) existing.note = annotationText(arg.note, ANNOTATION_MAX_NOTE).trim();
    if (arg.color !== undefined) {
      if (!ANNOTATION_COLORS.has(String(arg.color))) throw new ReadingError(ErrorCode.BAD_REQUEST, '不支持的批注颜色');
      existing.color = String(arg.color);
    }
    existing.updatedAt = nowIso();
    return this.store.upsertAnnotation(existing);
  }

  async deleteAnnotation(id) {
    await this.init();
    const key = String(id || '').trim();
    if (!key || key.length > 200) throw new ReadingError(ErrorCode.BAD_REQUEST, '批注 id 不合法');
    const removed = await this.store.removeAnnotation(key);
    if (!removed) throw new ReadingError(ErrorCode.NOT_FOUND, '找不到这条批注');
    return { deleted: true, id: key };
  }

  // ---- image proxy ----
  async fetchImage(url, sourceId = '') {
    await this.init();
    const u = String(url || '');
    if (!isHttpUrl(u)) throw new ReadingError(ErrorCode.INVALID_URL, '图片地址必须是 http/https');
    if (u.length > 8192) throw new ReadingError(ErrorCode.INVALID_URL, '图片地址过长');
    const source = sourceId ? this.store.getSource(String(sourceId)) : null;
    const headers = { Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5' };
    if (source?.sourceUrl && isHttpUrl(source.sourceUrl)) headers.Referer = source.sourceUrl;
    const response = await this.network.requestBuffer(u, {
      timeoutMs: 15000, maxBytes: 8 * 1024 * 1024, headers, sourceId: source?.id || 'image-proxy',
    });
    const type = String(response.contentType || '').split(';')[0].trim().toLowerCase();
    if (!response.ok) throw new ReadingError(ErrorCode.HTTP_ERROR, `图片请求失败（HTTP ${response.status}）`);
    if (type === 'image/svg+xml' || !/^image\/(png|jpeg|jpg|gif|webp|avif|bmp|x-icon)$/.test(type)) {
      // Some CDNs label images as application/octet-stream; sniff magic bytes only.
      const b = response.buffer || Buffer.alloc(0);
      const magic = (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) || (b[0] === 0xff && b[1] === 0xd8)
        || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46)
        || (b[0] === 0x42 && b[1] === 0x4d);
      if (!magic) throw new ReadingError(ErrorCode.PARSE_ERROR, '远程内容不是可显示的图片');
      return { buffer: response.buffer, contentType: type.startsWith('image/') ? type : 'image/png' };
    }
    return { buffer: response.buffer, contentType: type };
  }

  async fetchMedia(url, sourceId = '', range = '') {
    await this.init();
    const u = String(url || '');
    if (!isHttpUrl(u)) throw new ReadingError(ErrorCode.INVALID_URL, '媒体地址必须是 http/https');
    if (u.length > 8192) throw new ReadingError(ErrorCode.INVALID_URL, '媒体地址过长');
    const source = sourceId ? this.store.getSource(String(sourceId)) : null;
    const headers = { Accept: 'audio/*,video/*,application/vnd.apple.mpegurl,application/x-mpegurl,application/octet-stream,*/*;q=0.5' };
    if (source?.sourceUrl && isHttpUrl(source.sourceUrl)) headers.Referer = source.sourceUrl;
    const rawRange = String(range || '').trim();
    let effectiveRange = '';
    const match = rawRange.match(/^bytes=(\d*)-(\d*)$/i);
    if (match) {
      if (match[1] === '' && match[2] !== '') {
        const suffix = Number(match[2]);
        if (Number.isFinite(suffix) && suffix > 0) effectiveRange = `bytes=-${Math.min(suffix, 2 * 1024 * 1024)}`;
      } else if (match[1] !== '' && match[2] === '') {
        const start = Number(match[1]);
        if (Number.isFinite(start)) effectiveRange = `bytes=${start}-${start + 2 * 1024 * 1024 - 1}`;
      } else if (match[1] !== '' && match[2] !== '') {
        effectiveRange = rawRange;
      }
    }
    if (effectiveRange) headers.Range = effectiveRange;
    const response = await this.network.requestBuffer(u, {
      timeoutMs: 45000, maxBytes: 8 * 1024 * 1024, headers, sourceId: source?.id || 'media-proxy',
    });
    if (!response.ok) throw new ReadingError(ErrorCode.HTTP_ERROR, `媒体请求失败（HTTP ${response.status}）`);
    const type = String(response.contentType || '').split(';')[0].trim().toLowerCase();
    const isHls = /mpegurl/i.test(type) || /\.m3u8(?:$|[?#])/i.test(u);
    const isDirectMedia = /^(audio|video)\//.test(type);
    const isBinary = !type || type === 'application/octet-stream' || type === 'binary/octet-stream';
    if (!isHls && !isDirectMedia && !isBinary) throw new ReadingError(ErrorCode.PARSE_ERROR, '远程内容不是可播放的音频或视频');
    let contentType = isDirectMedia || isHls ? type : '';
    if (isHls) contentType = 'application/vnd.apple.mpegurl';
    if (!contentType) {
      if (/\.(mp3|m4a|aac|ogg|opus|flac|wav)(?:$|[?#])/i.test(u)) contentType = 'audio/mpeg';
      else if (/\.webm(?:$|[?#])/i.test(u)) contentType = 'video/webm';
      else if (/\.mov(?:$|[?#])/i.test(u)) contentType = 'video/quicktime';
      else if (/\.(mp4|m4v)(?:$|[?#])/i.test(u)) contentType = 'video/mp4';
      else contentType = 'application/octet-stream';
    }
    return {
      buffer: response.buffer, contentType, status: response.status,
      contentRange: response.headers?.['content-range'] || '',
      acceptRanges: response.headers?.['accept-ranges'] || '',
    };
  }

  async close() {
    try { await this.bridge?.closeActive?.(); } catch { /* best-effort */ }
    try { await this.network.close(); } catch { /* ignore */ }
  }
}
