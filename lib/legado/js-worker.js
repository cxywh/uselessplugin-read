// Dedicated worker that evaluates untrusted Legado JS with a synchronous QuickJS runtime.
// Network calls happen on a nested worker so this thread may block safely without freezing DSH.
import { parentPort, workerData } from 'node:worker_threads';
import { readFileSync } from 'node:fs';
import { newQuickJSWASMModule } from 'quickjs-emscripten';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { blockingHttpSync } from './net-blocking.js';
import { blockingRuleSync } from './rule-bridge.js';
import { ReadingError, ErrorCode } from '../errors.js';
import { cookieHeaderForUrl, updateCookieJar } from '../store.js';
import { desFallback } from './des-fallback.js';

const ERROR_PREFIX = '__READING_ERROR__';
const COMPAT_PRELUDE = readFileSync(new URL('./compat-prelude.js', import.meta.url), 'utf8');
const PRELUDE = `
var __readingInput = __INPUT__;
var result = __readingInput;
var baseUrl = __BASEURL__;
var __vars = __VARS__;
var __sourceMeta = __SOURCE__;
var __content = result;
var __contentSet = false;
var __contentBase = baseUrl;
function __unwrap(raw) {
  var r = JSON.parse(raw);
  if (!r.ok) {
    var e = r.error || {};
    throw new Error('${ERROR_PREFIX}' + JSON.stringify({ code: e.code || 'SCRIPT_ERROR', message: e.message || '脚本宿主调用失败' }));
  }
  return r.value;
}
function __host(op, payload) { return __unwrap(__hostCall(op, JSON.stringify(payload === undefined ? null : payload))); }
function __http(url, opts) {
  opts = opts || {};
  var payload = { url: String(url), method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body, timeoutMs: opts.timeoutMs, charset: opts.charset };
  var r = __host('http', payload);
  return r;
}
function __fixOptions(opts) {
  if (!opts || typeof opts !== 'object') return {};
  if (opts.method || opts.headers || opts.body || opts.charset || opts.timeoutMs || opts.redirects) return opts;
  return { headers: opts };
}
function __legadoError(error) {
  throw new Error('${ERROR_PREFIX}' + JSON.stringify({ code: error.code || 'SCRIPT_ERROR', message: error.message || '脚本执行失败' }));
}
var java = {
  ajax: function(url, opts) { return __http(url, __fixOptions(opts)).body; },
  connect: function(url, opts) {
    var r = __http(url, __fixOptions(opts));
    var s = new String(r.body);
    s.url = r.url;
    return s;
  },
  get: function(url, opts) {
    var o = __fixOptions(opts); o.method = 'GET';
    var r = __http(url, o);
    var s = new String(r.body);
    s.url = r.url;
    return s;
  },
  post: function(url, body, opts) {
    var o = __fixOptions(opts); o.method = 'POST'; o.body = body;
    var r = __http(url, o);
    var s = new String(r.body);
    s.url = r.url;
    return s;
  },
  getCookie: function(url, key) {
    var header = __host('cookie.get', { url: String(url) }) || '';
    if (!key) return header;
    var parts = String(header).split(';');
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i].trim(); var eq = p.indexOf('=');
      if (eq > 0 && p.slice(0, eq) === key) return p.slice(eq + 1);
    }
    return '';
  },
  setCookie: function(url, value) { return cookie.set(url, value); },
  md5Encode: function(text) { return __host('crypto', { action: 'md5', data: String(text) }); },
  md5Encode16: function(text) { return __host('crypto', { action: 'md5', data: String(text) }).substring(8, 24); },
  base64Encode: function(text) { return __host('crypto', { action: 'base64Encode', data: String(text) }); },
  base64Decode: function(text) { return __host('crypto', { action: 'base64Decode', data: String(text) }); },
  hexEncodeToString: function(text) { return __host('crypto', { action: 'hexEncode', data: String(text) }); },
  hexDecodeToString: function(text) { return __host('crypto', { action: 'hexDecode', data: String(text) }); },
  strToBytes: function(text) { var a = []; var s = String(text); for (var i = 0; i < s.length; i++) a.push(s.charCodeAt(i) & 255); return a; },
  bytesToStr: function(bytes) { var s = ''; for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i] & 255); return s; },
  log: function(message) { try { __host('log', { message: typeof message === 'string' ? message : JSON.stringify(message) }); } catch (e) {} },
  htmlFormat: function(text) { return String(text === undefined || text === null ? '' : text).replace(/<br\\s*\\/?>/gi, '\\n').replace(/<\\/p>/gi, '\\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'); },
  put: function(key, value) { var k = String(key); __vars[k] = value; __host('var.set', { key: k, value: value }); return value; },
  get: function(key, def) {
    var k = String(key);
    if (Object.prototype.hasOwnProperty.call(__vars, k)) return __vars[k];
    var value = __host('var.get', { key: k, default: def === undefined ? null : def });
    return value === null && def !== undefined ? def : value;
  },
  timeFormat: function(time, format) { return __formatTime(time, format, false); },
  timeFormatUTC: function(time, format) { return __formatTime(time, format, true); },
  encodeURI: function(text) { return encodeURIComponent(String(text === undefined || text === null ? '' : text)); },
  toast: function(message) { try { java.log('[toast] ' + String(message === undefined ? '' : message)); } catch (e) {} },
  longToast: function(message) { try { java.log('[toast] ' + String(message === undefined ? '' : message)); } catch (e) {} },
  openUrl: function(url) { try { java.log('[ignored openUrl] ' + String(url === undefined ? '' : url)); } catch (e) {} },
  open: function(url) { return java.openUrl(url); },
  openBrowser: function(url) { return java.openUrl(url); },
  setContent: function(content, base) {
    __content = content === undefined || content === null ? '' : content;
    __contentBase = base === undefined || base === null || base === '' ? baseUrl : String(base);
    __contentSet = true;
    return null;
  },
  getString: function(rule, html, isUrl) {
    var value = __ruleCall('eval', rule, html, isUrl);
    return value === undefined || value === null ? '' : String(value);
  },
  getStringList: function(rule, html, isUrl) {
    var value = __ruleCall('strings', rule, html, isUrl);
    if (!Array.isArray(value)) return [];
    var out = [];
    for (var i = 0; i < value.length; i++) out.push(value[i] === undefined || value[i] === null ? '' : String(value[i]));
    return out;
  },
  getElements: function(rule, html, isUrl) {
    var metas = __ruleCall('elements', rule, html, isUrl);
    return __makeElements(metas || [], __contentBase || baseUrl);
  },
  getElement: function(rule, html, isUrl) {
    var elements = java.getElements(rule, html, isUrl);
    return elements.length ? elements[0] : null;
  },
  startBrowser: function() { __legadoError({ code: 'SCRIPT_UNSUPPORTED', message: '内嵌脚本不支持 java.startBrowser；请导入声明式规则或改用桌面浏览器的 WebView 能力' }); },
  startBrowserAwait: function() { __legadoError({ code: 'SCRIPT_UNSUPPORTED', message: '内嵌脚本不支持 java.startBrowserAwait；请改用 WebView 规则或手动阅读' }); },
};
function __formatTime(value, format, utc) {
  var d;
  if (value && typeof value === 'object' && typeof value.getTime === 'function') d = value;
  else if (typeof value === 'number' || (typeof value === 'string' && /^-?\\d+$/.test(value))) d = new Date(Number(value));
  else if (value === undefined || value === null || value === '') d = new Date();
  else d = new Date(String(value));
  if (!d || isNaN(d.getTime())) return '';
  var f = format || 'yyyy-MM-dd HH:mm:ss';
  var y = utc ? d.getUTCFullYear() : d.getFullYear();
  var mo = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
  var da = utc ? d.getUTCDate() : d.getDate();
  var hh = utc ? d.getUTCHours() : d.getHours();
  var mi = utc ? d.getUTCMinutes() : d.getMinutes();
  var ss = utc ? d.getUTCSeconds() : d.getSeconds();
  var ms = utc ? d.getUTCMilliseconds() : d.getMilliseconds();
  var map = { yyyy: String(y), MM: __pad2(mo, 2), dd: __pad2(da, 2), HH: __pad2(hh, 2), mm: __pad2(mi, 2), ss: __pad2(ss, 2), SSS: __pad2(ms, 3) };
  return f.replace(/yyyy|MM|dd|HH|mm|ss|SSS/g, function(token) { return map[token]; });
}
function __pad2(n, width) { var s = String(n); while (s.length < width) s = '0' + s; return s; }
function __currentContent() { return __contentSet ? __content : result; }
function __rulePayload(rule, html, isUrl) {
  var input, base;
  if (html === undefined || html === null) {
    input = __currentContent();
    base = __contentBase || baseUrl;
  } else if (isUrl && typeof html === 'string' && /^https?:\\/\\//i.test(html)) {
    var url = String(html);
    input = java.ajax(url);
    base = url;
  } else {
    input = html;
    base = __contentBase || baseUrl;
  }
  return { rule: String(rule === undefined || rule === null ? '' : rule), input: input === undefined ? null : input, baseUrl: base || '' };
}
function __ruleCall(op, rule, html, isUrl) {
  var payload = __rulePayload(rule, html, isUrl);
  return __host('rule.' + op, payload);
}
function __Element(meta, base) {
  meta = meta || {};
  this.__html = String(meta.html || '');
  this.__text = String(meta.text || '');
  this.__attrs = meta.attrs || {};
  this.__base = base || '';
}
__Element.prototype.text = function() { return this.__text; };
__Element.prototype.attr = function(name) {
  var key = String(name || '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(this.__attrs, key) ? this.__attrs[key] : '';
};
__Element.prototype.hasAttr = function(name) { return Object.prototype.hasOwnProperty.call(this.__attrs, String(name || '').toLowerCase()); };
__Element.prototype.html = function() { return this.__html; };
__Element.prototype.outerHtml = function() { return this.__html; };
__Element.prototype.toString = function() { return this.__html; };
__Element.prototype.select = function(rule) {
  var metas = __host('rule.elements', { rule: String(rule || ''), input: this.__html, baseUrl: this.__base });
  return __makeElements(metas || [], this.__base);
};
function __decorateElements(arr, base) {
  arr.toArray = function() { return arr.slice(); };
  arr.text = function() { var out = []; for (var i = 0; i < arr.length; i++) { var t = arr[i].text(); if (t) out.push(t); } return out.join(' '); };
  arr.attr = function(name) { for (var i = 0; i < arr.length; i++) { var v = arr[i].attr(name); if (v) return v; } return ''; };
  arr.html = function() { return arr.length ? arr[0].html() : ''; };
  arr.first = function() { return arr.length ? arr[0] : null; };
  arr.last = function() { return arr.length ? arr[arr.length - 1] : null; };
  arr.eq = function(index) { return __decorateElements(index >= 0 && index < arr.length ? [arr[index]] : [], base); };
  arr.select = function(rule) { var out = []; for (var i = 0; i < arr.length; i++) out = out.concat(arr[i].select(rule).toArray()); return __decorateElements(out, base); };
  return arr;
}
function __makeElements(metas, base) {
  var arr = [];
  if (Array.isArray(metas)) for (var i = 0; i < metas.length; i++) arr.push(new __Element(metas[i], base));
  return __decorateElements(arr, base);
}
var cookie = {
  getCookie: function(url, key) { return java.getCookie(url, key); },
  setCookie: function(url, value) { return __host('cookie.set', { url: String(url), cookie: String(value) }); },
  removeCookie: function(url) { return __host('cookie.remove', { url: String(url) }); },
};
var host = {
  connect: function(url, opts) { return java.connect(url, opts); },
  get: function(url, opts) { return java.get(url, opts); },
  post: function(url, body, opts) { return java.post(url, body, opts); },
};
var cache = {
  get: function(key, def) { try { var v = __storageGet('cache', String(key)); return v === undefined ? def : v; } catch (e) { return def; } },
  put: function(key, value) { __storagePut('cache', String(key), value); },
  delete: function(key) { __storageDelete('cache', String(key)); },
};
var store = {
  get: function(key, def) { try { var v = __storageGet('store', String(key)); return v === undefined ? def : v; } catch (e) { return def; } },
  put: function(key, value) { __storagePut('store', String(key), value); },
  delete: function(key) { __storageDelete('store', String(key)); },
};
var source = {
  bookSourceName: __sourceMeta.name || '',
  bookSourceUrl: __sourceMeta.url || '',
  bookSourceGroup: __sourceMeta.group || '',
  bookSourceComment: __sourceMeta.comment || '',
  bookSourceType: __sourceMeta.type || 0,
  key: __sourceMeta.url || '',
  getKey: function() { return __sourceMeta.url || __sourceMeta.key || ''; },
  get: function(key, def) { return java.get(key, def); },
  put: function(key, value) { return java.put(key, value); },
  getVariable: function() { return __vars; },
  setVariable: function(key, value) { __vars[String(key)] = value; __host('var.set', { key: String(key), value: value }); },
};
function __storageGet(area, key) { var all = __host('storage.get', { area: area }) || {}; return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : undefined; }
function __storagePut(area, key, value) { __host('storage.put', { area: area, key: key, value: value }); }
function __storageDelete(area, key) { __host('storage.delete', { area: area, key: key }); }
function fetch(url, opts) {
  var o = __fixOptions(opts);
  if (o.body !== undefined && typeof o.body !== 'string') { try { o.body = JSON.stringify(o.body); } catch (e) { o.body = String(o.body); } }
  var r = __http(url, o);
  return {
    ok: r.ok, status: r.status, url: r.url, headers: r.headers || {},
    text: function() { return r.body; },
    json: function() { return JSON.parse(r.body); },
  };
}
function sleep(ms) { __host('sleep', { ms: Number(ms) || 0 }); }
function __encode(value) { return JSON.stringify(value === undefined ? null : value); }
`;

function lit(value) {
  return JSON.stringify(value === undefined ? null : value);
}

function stripNoise(code) {
  return String(code)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ')
    .replace(/'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"/g, "''");
}

function needsFunctionWrapper(code) {
  const clean = stripNoise(code);
  // Only a top-level return/await needs an async function wrapper. A `return`
  // inside a helper function must NOT cause the whole source to be wrapped:
  // wrapping hides top-level `var java/source` from `this` inside helpers and
  // also discards QuickJS's completion value for scripts that end in an
  // expression (for example `searchUrl` scripts that just evaluate a URL).
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '{') { depth++; continue; }
    if (ch === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth !== 0) continue;
    const prev = i > 0 ? clean[i - 1] : '';
    if (/[\w$]/.test(prev)) continue;
    const rest = clean.slice(i);
    if (/^(?:return|await)\b/.test(rest)) return true;
  }
  return false;
}

function serializeError(error) {
  if (error instanceof ReadingError) return { code: error.code, message: error.message, ...(error.details !== undefined ? { details: error.details } : {}) };
  return { code: error?.code && /^[A-Z_]+$/.test(error.code) ? error.code : ErrorCode.SCRIPT_ERROR, message: String(error?.message || error || 'Legado 脚本执行失败') };
}

function makeErrorFromMarker(message, fallback = 'Legado 脚本执行失败', stack = '') {
  const text = String(message || '');
  const idx = text.indexOf(ERROR_PREFIX);
  if (idx >= 0) {
    try {
      const data = JSON.parse(text.slice(idx + ERROR_PREFIX.length));
      return new ReadingError(data.code || ErrorCode.SCRIPT_ERROR, data.message || fallback);
    } catch { /* fall through */ }
  }
  if (/interrupted/i.test(text)) return new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
  if (/out of memory|cannot allocate|memory limit/i.test(text)) return new ReadingError(ErrorCode.SCRIPT_MEMORY, 'Legado 脚本内存超限');
  const line = String(stack || '').match(/(?:legado-script\.js|result-fallback\.js|compat-headers\.js)[:?](\d+)/);
  const debugStack = process.env.READING_DEBUG_STACK ? `\nSTACK:${stack || ''}` : '';
  return new ReadingError(ErrorCode.SCRIPT_ERROR, `${fallback}：${text || '未知错误'}${line ? `（脚本第 ${line[1]} 行）` : ''}${debugStack}`);
}

function debugSourceLine(stack, source) {
  if (!process.env.READING_DEBUG_LINES) return;
  const match = String(stack || '').match(/legado-script\.js[:?](\d+)/);
  if (!match) return;
  const line = Number(match[1]);
  const lines = String(source || '').split('\n');
  const from = Math.max(1, line - 3);
  const to = Math.min(lines.length, line + 2);
  const excerpt = [];
  for (let i = from; i <= to; i++) excerpt.push(`${i}${i === line ? ' >>' : '   '}: ${lines[i - 1]}`);
  console.error(`[reading-script-line]\n${excerpt.join('\n')}`);
}

async function main() {
  const data = workerData || {};
  const network = data.network || {};
  const deadline = Date.now() + (Number(data.timeoutMs) || 6000);
  let jar = Array.isArray(data.jar) ? data.jar : [];
  let vars = data.vars && typeof data.vars === 'object' ? { ...data.vars } : {};
  const storage = data.storage && typeof data.storage === 'object' ? { cache: { ...(data.storage.cache || {}) }, store: { ...(data.storage.store || {}) } } : { cache: {}, store: {} };
  const logs = [];
  const sourceId = data.sourceId || '';

  function hostResult(op, payload) {
    try {
      switch (op) {
        case 'http': {
          const url = String(payload?.url || '');
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
          const opts = {
            method: payload?.method || 'GET', headers: payload?.headers || {}, body: payload?.body,
            timeoutMs: Math.min(Number(payload?.timeoutMs) || Number(network.requestTimeoutMs) || 20000, Math.max(1000, Number(network.requestTimeoutMs) || 20000)),
            charset: payload?.charset || '', sourceId, jar,
            maxBytes: Number(network.maxBytes) || 8 * 1024 * 1024,
          };
          const response = blockingHttpSync({ url, sourceId, options: opts }, network, remaining);
          if (!response.ok) {
            const e = response.error || {};
            throw new ReadingError(e.code || ErrorCode.NETWORK, e.message || '脚本网络请求失败');
          }
          jar = Array.isArray(response.value.jar) ? response.value.jar : jar;
          return { ok: true, value: response.value };
        }
        case 'tcpConnect': {
          const host = String(payload?.host || '').trim();
          const port = Number(payload?.port);
          if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
            throw new ReadingError(ErrorCode.INVALID_URL, '无效的 TCP 主机或端口');
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
          const timeoutMs = Math.max(100, Math.min(
            Number(payload?.timeoutMs) || 5000,
            remaining,
            Number(network.requestTimeoutMs) || 20000,
          ));
          const response = blockingHttpSync({ kind: 'tcp', host, port, timeoutMs, sourceId }, network, remaining);
          if (!response.ok) {
            const e = response.error || {};
            throw new ReadingError(e.code || ErrorCode.NETWORK, e.message || '脚本 TCP 连接失败');
          }
          return { ok: true, value: response.value };
        }
        case 'cookie.get':
          return { ok: true, value: cookieHeaderForUrl(jar, String(payload?.url || '')) };
        case 'cookie.set': {
          jar = updateCookieJar(jar, String(payload?.url || ''), [String(payload?.cookie || '')]);
          return { ok: true, value: null };
        }
        case 'cookie.remove': {
          let host = '';
          try { host = new URL(String(payload?.url || '')).hostname.toLowerCase(); } catch { host = ''; }
          jar = jar.filter((c) => !(host && (host === c.domain || host.endsWith(`.${c.domain}`))));
          return { ok: true, value: null };
        }
        case 'var.get':
          return { ok: true, value: payload?.key in vars ? vars[payload.key] : (payload?.default ?? null) };
        case 'var.set':
          vars[String(payload?.key)] = payload?.value;
          return { ok: true, value: null };
        case 'storage.get':
          return { ok: true, value: { ...(storage[payload?.area] || {}) } };
        case 'storage.put':
          if (storage[payload?.area]) storage[payload.area][String(payload?.key)] = payload?.value;
          return { ok: true, value: null };
        case 'storage.delete':
          if (storage[payload?.area]) delete storage[payload.area][String(payload?.key)];
          return { ok: true, value: null };
        case 'crypto':
          return { ok: true, value: cryptoOperation(payload, { converter, sourceId }) };
        case 'log':
          if (logs.length < 200) logs.push(String(payload?.message ?? ''));
          return { ok: true, value: null };
        case 'sleep': {
          const left = Math.max(0, deadline - Date.now());
          const ms = Math.max(0, Math.min(Number(payload?.ms) || 0, left));
          if (ms > 0) {
            try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ }
          } else if (Number(payload?.ms) > 0) {
            throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
          }
          return { ok: true, value: null };
        }
        case 'rule.eval':
        case 'rule.strings':
        case 'rule.elements': {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
          const response = blockingRuleSync({
            op: op.slice('rule.'.length),
            rule: String(payload?.rule ?? ''),
            input: payload?.input === undefined ? null : payload?.input,
            baseUrl: payload?.baseUrl || '',
            env: { ...vars },
          }, {
            env: data.env || {},
            network: data.network || {},
            source: data.source || {},
            sourceId,
            timeoutMs: data.timeoutMs,
          }, remaining);
          if (!response?.ok) {
            const e = response?.error || {};
            throw new ReadingError(e.code || ErrorCode.SCRIPT_ERROR, e.message || 'Legado 规则求值失败');
          }
          return { ok: true, value: response.value };
        }
        default:
          return { ok: false, error: { code: ErrorCode.SCRIPT_UNSUPPORTED, message: `不支持的脚本宿主操作：${op}` } };
      }
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  }

  // opencc-js ships large dictionaries; only load it for sources that call
  // java.t2s/java.s2t so ordinary scripts keep their fast worker startup.
  let converter = null;
  const scriptText = `${String(data.code || '')}\n${String(data.source?.jsLib || '')}`;
  if (/\.\s*(?:t2s|s2t)\s*\(/.test(scriptText)) {
    try {
      const OpenCC = await import('opencc-js');
      const toSimplified = OpenCC.Converter({ from: 't', to: 'cn' });
      const toTraditional = OpenCC.Converter({ from: 'cn', to: 't' });
      converter = { t2s: toSimplified, s2t: toTraditional };
    } catch (error) {
      throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, `繁简转换初始化失败：${error?.message || error}`);
    }
  }

  const QuickJS = await newQuickJSWASMModule();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(Math.max(2, Number(data.memoryLimitMb) || 32) * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  runtime.setInterruptHandler(() => Date.now() > deadline);
  const context = runtime.newContext();
  let handle;
  try {
    const hostFn = context.newFunction('__hostCall', (opHandle, payloadHandle) => {
      const op = context.getString(opHandle);
      let payload = null;
      try { payload = JSON.parse(context.getString(payloadHandle) || 'null'); } catch { payload = null; }
      return context.newString(JSON.stringify(hostResult(op, payload)));
    });
    context.setProp(context.global, '__hostCall', hostFn);
    hostFn.dispose();

    const prelude = PRELUDE
      .replace('__INPUT__', () => lit(data.input))
      .replace('__BASEURL__', () => lit(data.baseUrl || ''))
      .replace('__VARS__', () => lit(vars))
      .replace('__SOURCE__', () => lit(data.source || {}));
    const env = data.env && typeof data.env === 'object' ? data.env : {};
    let envCode = '';
    for (const [key, value] of Object.entries(env)) {
      if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) continue;
      if (['source', 'result', 'java', 'cookie', 'cache', 'store', 'fetch', 'sleep', '__vars', 'baseUrl', 'baseUrl'].includes(key)) continue;
      envCode += `\nglobalThis[${lit(key)}] = ${lit(value)};`;
    }
    const code = String(data.code || '');
    const functionMode = needsFunctionWrapper(code);
    const expose = [
      'Object.assign(globalThis, {',
      '  result: result, baseUrl: baseUrl, __readingInput: __readingInput, input: __readingInput,',
      '  java: java, cookie: cookie, host: host, cache: cache, store: store, source: source,',
      '  fetch: fetch, sleep: sleep, Packages: Packages, javax: javax, org: org,',
      '  okhttp3: okhttp3, cn: cn, JavaImporter: JavaImporter, __compatResponse: __compatResponse',
      '});',
      "if (typeof globalThis.src === 'undefined') globalThis.src = __readingInput;",
    ].join('\n');
    // Keep the runtime helpers in their own closure: Legado scripts frequently
    // declare top-level `let baseUrl` (or similar names), which is a syntax
    // error if our prelude used a top-level `var baseUrl` in the same script.
    // Exposing the public bindings as global properties lets user `let`
    // declarations shadow them while plain references keep working.
    const setup = `(function() {\n${prelude}\n${COMPAT_PRELUDE}\n${envCode}\n${expose}\n})();`;
    const source = functionMode
      // A script that only uses top-level `await` ends with an undefined completion
      // value; Legado scripts report their outcome through `result`. An explicit
      // `return` in the script still wins because it exits before this tail.
      ? `${setup}\n(async function() {\n${code}\n;return typeof result !== 'undefined' ? result : undefined;\n}).call(globalThis)`
      : `${setup}\n${code}`;
    const evaluated = context.evalCode(source, 'legado-script.js');
    if (evaluated.error) {
      const dumped = context.dump(evaluated.error);
      evaluated.error.dispose();
      debugSourceLine(dumped?.stack, source);
      throw makeErrorFromMarker(dumped?.message || String(dumped), 'Legado 脚本执行失败', dumped?.stack);
    }
    handle = evaluated.value;
    let finalDump;
    let resolved = false;
    for (let round = 0; round < 100000; round++) {
      if (Date.now() > deadline) throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本执行超时');
      const state = context.getPromiseState(handle);
      if (state.type === 'fulfilled') {
        const resultHandle = state.value;
        finalDump = context.dump(resultHandle);
        if (resultHandle !== handle) resultHandle.dispose();
        resolved = true;
        break;
      }
      if (state.type === 'rejected') {
        const errorHandle = state.error;
        const dumped = context.dump(errorHandle);
        if (errorHandle !== handle) errorHandle.dispose();
        debugSourceLine(dumped?.stack, source);
        throw makeErrorFromMarker(dumped?.message || String(dumped), 'Legado 脚本执行失败', dumped?.stack);
      }
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        const dumped = context.dump(jobs.error);
        jobs.error.dispose();
        debugSourceLine(dumped?.stack, source);
        throw makeErrorFromMarker(dumped?.message || String(dumped), 'Legado 脚本执行失败', dumped?.stack);
      }
      if (!jobs.value) {
        throw new ReadingError(ErrorCode.SCRIPT_ERROR, 'Legado 脚本返回了未完成的 Promise（可能存在不会结束的异步操作）');
      }
    }
    if (!resolved) throw new ReadingError(ErrorCode.SCRIPT_TIMEOUT, 'Legado 脚本 Promise 任务过多');
    // Legado scripts often assign `result` and end with control-flow
    // statements (`if (...) { ... }`). QuickJS then reports an empty
    // completion value even though `result` was set, so fall back to it.
    if (finalDump === undefined) {
      try {
        const resultEval = context.evalCode('typeof globalThis.result === "undefined" ? undefined : globalThis.result', 'result-fallback.js');
        if (!resultEval.error && resultEval.value) {
          const dumpedResult = context.dump(resultEval.value);
          if (dumpedResult !== undefined && dumpedResult !== null) finalDump = dumpedResult;
          resultEval.value.dispose();
        }
        if (resultEval.error) resultEval.error.dispose();
      } catch { /* keep undefined */ }
    }
    let compatHeaders = null;
    try {
      const headerEval = context.evalCode('JSON.stringify(typeof globalThis.__readingCompatHeaders === "object" && globalThis.__readingCompatHeaders ? globalThis.__readingCompatHeaders : null)', 'compat-headers.js');
      if (!headerEval.error) {
        const dumpedHeaders = context.dump(headerEval.value);
        if (typeof dumpedHeaders === 'string') compatHeaders = JSON.parse(dumpedHeaders);
      }
      if (headerEval.value) headerEval.value.dispose();
      if (headerEval.error) headerEval.error.dispose();
    } catch { compatHeaders = null; }
    handle.dispose();
    handle = undefined;
    return { ok: true, value: { value: finalDump === undefined ? null : finalDump, headers: compatHeaders, jar, vars, logs, storage } };
  } catch (error) {
    return { ok: false, error: serializeError(error) };
  } finally {
    try { if (handle) handle.dispose(); } catch { /* ignore */ }
    try { context.dispose(); } catch { /* ignore */ }
    try { runtime.dispose(); } catch { /* ignore */ }
  }
}

function normalizeDigestAlgorithm(value, fallback) {
  const name = String(value || fallback || 'md5').toLowerCase().replace(/[-_\s]/g, '');
  const aliases = {
    md5: 'md5', sha1: 'sha1', sha224: 'sha224', sha256: 'sha256', sha384: 'sha384',
    sha512: 'sha512', sha3256: 'sha3-256', sha3384: 'sha3-384', sha3512: 'sha3-512',
  };
  return aliases[name] || name;
}

function normalizeHmacAlgorithm(value) {
  const name = String(value || 'HmacMD5').replace(/^hmac[-_]?/i, '').toLowerCase().replace(/[-_\s]/g, '');
  return normalizeDigestAlgorithm(name, 'md5');
}

function bytesFromPayload(value, encoding = 'utf8') {
  if (Array.isArray(value)) return Buffer.from(value.map((x) => Number(x) & 255));
  if (value && ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  const text = value === undefined || value === null ? '' : String(value);
  const enc = String(encoding || 'utf8').toLowerCase().replace(/[-_]/g, '');
  if (enc === 'base64' || enc === 'base64url') return Buffer.from(text, enc);
  if (enc === 'hex') return Buffer.from(text, 'hex');
  if (enc === 'latin1' || enc === 'binary' || enc === 'iso88591') return Buffer.from(text, 'latin1');
  if (enc === 'ascii') return Buffer.from(text, 'ascii');
  return Buffer.from(text, 'utf8');
}

function outputBytes(buffer, encoding) {
  const enc = String(encoding || 'bytes').toLowerCase();
  if (enc === 'bytes' || enc === 'bytearray') return [...buffer];
  if (enc === 'base64url') return buffer.toString('base64url');
  if (enc === 'base64') return buffer.toString('base64');
  if (enc === 'hex') return buffer.toString('hex');
  if (enc === 'latin1' || enc === 'binary') return buffer.toString('latin1');
  return buffer.toString('utf8');
}

function parseTransformation(transformation) {
  const parts = String(transformation || 'AES/CBC/PKCS5Padding').split('/');
  let algorithm = (parts[0] || 'AES').trim();
  const mode = (parts[1] || 'ECB').trim().toLowerCase();
  const padding = (parts[2] || 'PKCS5Padding').trim();
  const lowerAlg = algorithm.toLowerCase().replace(/[-_]/g, '');
  if (lowerAlg === 'aes') algorithm = 'aes';
  else if (lowerAlg === 'des') algorithm = 'des';
  else if (lowerAlg === 'desede' || lowerAlg === 'tripledes' || lowerAlg === '3des') algorithm = 'des-ede3';
  else if (lowerAlg === 'rc4' || lowerAlg === 'arc4') algorithm = 'rc4';
  else algorithm = lowerAlg;
  return { algorithm, mode, padding };
}

function symmetricCrypto(payload) {
  const action = payload?.action === 'symCrypto' ? payload : null;
  if (!action) return null;
  const { algorithm, mode, padding } = parseTransformation(payload.transformation);
  const key = bytesFromPayload(payload.key);
  let iv = payload.iv === undefined || payload.iv === null ? null : bytesFromPayload(payload.iv);
  if (!key.length) throw new ReadingError(ErrorCode.SCRIPT_ERROR, '加密密钥不能为空');
  const lowerPadding = String(padding || '').toLowerCase();
  const streaming = ['ctr', 'ofb', 'cfb', 'cfb8', 'gcm', 'ccm', 'chacha20', 'chacha20poly1305'].includes(mode) || algorithm === 'rc4';

  let nodeAlgorithm = algorithm;
  let nodeKey = key;
  if (algorithm === 'aes') {
    const bits = key.length * 8;
    if (![128, 192, 256].includes(bits)) throw new ReadingError(ErrorCode.SCRIPT_ERROR, `不支持 AES 密钥长度：${key.length} 字节`);
    nodeAlgorithm = `aes-${bits}-${mode}`;
  } else if (algorithm === 'des') {
    if (key.length !== 8) throw new ReadingError(ErrorCode.SCRIPT_ERROR, 'DES 密钥需要 8 字节');
    // OpenSSL 3 disables the single-DES provider by default. EDE with the
    // same key repeated three times is mathematically equivalent to DES and
    // remains available through the default provider.
    nodeAlgorithm = `des-ede3-${mode}`;
    nodeKey = Buffer.concat([key, key, key]);
  } else if (algorithm === 'des-ede3') {
    if (key.length !== 24) throw new ReadingError(ErrorCode.SCRIPT_ERROR, '3DES 密钥需要 24 字节');
    nodeAlgorithm = `des-ede3-${mode}`;
  } else if (algorithm === 'rc4') {
    nodeAlgorithm = 'rc4';
  } else {
    throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, `不支持的加密算法：${payload.transformation}`);
  }

  if (mode !== 'ecb' && !iv) {
    if (mode === 'gcm') throw new ReadingError(ErrorCode.SCRIPT_ERROR, 'GCM 加密需要 iv');
    // Legado's legacy wrappers occasionally omit iv for CBC; use zero IV rather
    // than silently producing random ciphertext that the caller cannot decrypt.
    iv = Buffer.alloc(algorithm === 'aes' ? 16 : (algorithm === 'des' ? 8 : 8));
  }
  if (mode === 'ecb') iv = null;
  const data = payload.mode === 'decrypt'
    ? bytesFromPayload(payload.data, payload.inputEncoding || 'base64')
    : bytesFromPayload(payload.data, payload.inputEncoding || 'utf8');
  let decipherData = data;
  if (mode === 'gcm' && payload.mode === 'decrypt') {
    const tagLength = Math.max(4, Math.min(16, Math.round((Number(payload.tagLength) || 128) / 8)));
    if (decipherData.length < tagLength) throw new ReadingError(ErrorCode.SCRIPT_ERROR, 'GCM 密文缺少认证标签');
    var authTag = decipherData.subarray(decipherData.length - tagLength);
    decipherData = decipherData.subarray(0, decipherData.length - tagLength);
  }
  const needsZeroPadding = !streaming && ['zeropadding', 'zero'].includes(lowerPadding);
  let input = decipherData;
  if (payload.mode !== 'decrypt' && needsZeroPadding) {
    const blockSize = algorithm === 'aes' ? 16 : 8;
    if (input.length % blockSize !== 0) input = Buffer.concat([input, Buffer.alloc(blockSize - (input.length % blockSize))]);
  }
  let cipher;
  try {
    if (payload.mode === 'decrypt') {
      cipher = crypto.createDecipheriv(nodeAlgorithm, nodeKey, iv, { authTagLength: mode === 'gcm' ? 16 : undefined });
      if (mode === 'gcm') cipher.setAuthTag(authTag);
    } else {
      cipher = crypto.createCipheriv(nodeAlgorithm, nodeKey, iv, { authTagLength: mode === 'gcm' ? 16 : undefined });
    }
    if (!streaming && !needsZeroPadding && lowerPadding !== 'nopadding') cipher.setAutoPadding(true);
    else if (lowerPadding === 'nopadding' || needsZeroPadding || ['ctr', 'ofb', 'cfb', 'cfb8'].includes(mode)) cipher.setAutoPadding(false);
    let output = cipher.update(input);
    output = Buffer.concat([output, cipher.final()]);
    if (mode === 'gcm' && payload.mode !== 'decrypt') {
      const tag = cipher.getAuthTag();
      output = Buffer.concat([output, tag]);
    }
    if (payload.mode === 'decrypt' && needsZeroPadding) {
      let end = output.length;
      while (end > 0 && output[end - 1] === 0) end--;
      output = output.subarray(0, end);
    }
    return outputBytes(output, payload.outputEncoding || 'bytes');
  } catch (error) {
    if (error instanceof ReadingError) throw error;
    if ((algorithm === 'des' || algorithm === 'des-ede3') && /unknown cipher|unsupported|not supported/i.test(String(error?.message || error))) {
      try {
        const output = desFallback({
          key: nodeKey, iv, mode, decrypt: payload.mode === 'decrypt',
          input, padding: lowerPadding,
        });
        return outputBytes(output, payload.outputEncoding || 'bytes');
      } catch (fallbackError) {
        throw new ReadingError(ErrorCode.SCRIPT_ERROR, `加解密失败（${payload.transformation}）：${fallbackError?.message || fallbackError}`);
      }
    }
    throw new ReadingError(ErrorCode.SCRIPT_ERROR, `加解密失败（${payload.transformation}）：${error?.message || error}`);
  }
}

function cryptoOperation(payload, context = {}) {
  const data = payload?.data === undefined || payload?.data === null ? '' : payload.data;
  switch (payload?.action) {
    case 'md5': return crypto.createHash('md5').update(String(data), 'utf8').digest('hex');
    case 'base64Encode': return Buffer.from(String(data), 'utf8').toString('base64');
    case 'base64Decode': return Buffer.from(String(data), 'base64').toString('utf8');
    case 'hexEncode': return Buffer.from(String(data), 'utf8').toString('hex');
    case 'hexDecode': return Buffer.from(String(data), 'hex').toString('utf8');
    case 'bytesFrom': return [...bytesFromPayload(data, payload.encoding || payload.inputEncoding || 'utf8')];
    case 'bytesTo': return outputBytes(bytesFromPayload(payload.bytes ?? data, payload.inputEncoding || 'bytes'), payload.encoding || 'utf8');
    case 'digest': {
      const algorithm = normalizeDigestAlgorithm(payload.algorithm, 'md5');
      const input = bytesFromPayload(data, payload.inputEncoding || 'utf8');
      let output;
      try { output = crypto.createHash(algorithm).update(input).digest(); }
      catch (error) { throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, `不支持的摘要算法：${payload.algorithm || algorithm}（${error?.message || error}）`); }
      return outputBytes(output, payload.output || 'hex');
    }
    case 'hmac': {
      const algorithm = normalizeHmacAlgorithm(payload.algorithm);
      const key = bytesFromPayload(payload.key, payload.keyEncoding || 'utf8');
      const input = bytesFromPayload(data, payload.inputEncoding || 'utf8');
      let output;
      try { output = crypto.createHmac(algorithm, key).update(input).digest(); }
      catch (error) { throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, `不支持的 HMAC 算法：${payload.algorithm || algorithm}（${error?.message || error}）`); }
      return outputBytes(output, payload.output || 'hex');
    }
    case 'symCrypto': return symmetricCrypto(payload);
    case 'inflate':
    case 'deflate': {
      const input = bytesFromPayload(payload.data ?? payload.bytes, payload.inputEncoding || 'bytes');
      const nowrap = payload.nowrap === true;
      try {
        const output = payload.action === 'deflate'
          ? (nowrap ? zlib.deflateRawSync(input) : zlib.deflateSync(input))
          : (nowrap ? zlib.inflateRawSync(input) : zlib.inflateSync(input));
        return [...output];
      } catch (error) {
        throw new ReadingError(ErrorCode.SCRIPT_ERROR, `${payload.action === 'deflate' ? '压缩' : '解压'}失败：${error?.message || error}`);
      }
    }
    case 'randomUUID': return crypto.randomUUID();
    case 'randomBytes': {
      const length = Math.max(0, Math.min(65536, Number(payload.length) || 0));
      return [...crypto.randomBytes(length)];
    }
    case 'sign':
    case 'verify': {
      const key = bytesFromPayload(payload.key, 'bytes');
      const input = bytesFromPayload(payload.data ?? payload.bytes, payload.inputEncoding || 'bytes');
      const rawAlg = String(payload.algorithm || 'SHA256withRSA');
      const lower = rawAlg.toLowerCase().replace(/\s+/g, '');
      const digest = ['sha512', 'sha384', 'sha256', 'sha1', 'md5'].find((name) => lower.includes(name)) || rawAlg;
      const requestedType = String(payload.keyType || (payload.action === 'verify' ? 'spki' : 'pkcs8')).toLowerCase();
      const nodeKeyType = payload.action === 'verify' && (requestedType === 'x509' || requestedType === 'spki') ? 'spki' : requestedType;
      try {
        if (payload.action === 'sign') {
          const signature = crypto.createSign(digest).update(input).sign({ key, format: 'der', type: nodeKeyType });
          return outputBytes(signature, payload.output || 'bytes');
        }
        const sig = bytesFromPayload(payload.signature, 'bytes');
        return crypto.createVerify(digest).update(input).verify({ key, format: 'der', type: nodeKeyType }, sig);
      } catch (error) {
        if (payload.action === 'verify') return false;
        throw new ReadingError(ErrorCode.SCRIPT_ERROR, `签名失败（${rawAlg}）：${error?.message || error}`);
      }
    }
    case 'deviceId': return crypto.createHash('sha256').update(`uselessplugin-reading-device:${context.sourceId || ''}`).digest('hex').slice(0, 16);
    case 'url': {
      try {
        const rawUrl = payload.url !== undefined && payload.url !== null ? payload.url : data;
        const url = new URL(String(rawUrl), payload.base ? String(payload.base) : undefined);
        return {
          href: url.href, protocol: url.protocol, host: url.host, hostname: url.hostname,
          port: url.port, pathname: url.pathname, search: url.search, hash: url.hash,
          origin: url.origin, username: url.username, password: url.password,
        };
      } catch (error) {
        throw new ReadingError(ErrorCode.SCRIPT_ERROR, `无效 URL：${data}（${error?.message || error}）`);
      }
    }
    case 't2s':
    case 's2t': {
      const convert = context.converter?.[payload.action];
      if (typeof convert !== 'function') return String(data);
      return convert(String(data));
    }
    case 'aesEncrypt':
    case 'aesDecrypt': {
      const key = Buffer.from(String(payload.key || ''), payload.keyEncoding === 'hex' ? 'hex' : 'utf8');
      const iv = Buffer.from(String(payload.iv || ''), payload.ivEncoding === 'hex' ? 'hex' : 'utf8');
      const algorithm = payload.algorithm === 'ecb' ? 'aes-128-ecb' : (key.length === 32 ? 'aes-256-cbc' : (key.length === 24 ? 'aes-192-cbc' : 'aes-128-cbc'));
      const cipher = payload.action === 'aesEncrypt' ? crypto.createCipheriv(algorithm, key, payload.algorithm === 'ecb' ? null : iv) : crypto.createDecipheriv(algorithm, key, payload.algorithm === 'ecb' ? null : iv);
      let out = cipher.update(payload.action === 'aesEncrypt' ? String(data) : Buffer.from(String(data), 'base64'));
      out = Buffer.concat([out, cipher.final()]);
      return payload.action === 'aesEncrypt' ? out.toString('base64') : out.toString('utf8');
    }
    default: throw new ReadingError(ErrorCode.SCRIPT_UNSUPPORTED, `不支持的加密操作：${payload?.action}`);
  }
}
main().then((result) => parentPort.postMessage(result)).catch((error) => {
  parentPort.postMessage({ ok: false, error: serializeError(error) });
});
