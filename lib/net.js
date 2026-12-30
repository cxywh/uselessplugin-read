import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import iconv from 'iconv-lite';
import { Agent, fetch as undiciFetch } from 'undici';
import { ErrorCode, ReadingError } from './errors.js';
import { cookieHeaderForUrl, updateCookieJar } from './store.js';
import { Semaphore, sleep } from './util.js';

const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, part) => ((acc << 8) + Number(part)) >>> 0, 0);
}

function inV4Range(ipInt, base, bits) {
  const baseInt = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

export function isPrivateOrReservedIp(ip) {
  let address = String(ip || '').trim().toLowerCase();
  if (address.startsWith('[') && address.endsWith(']')) address = address.slice(1, -1);
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  if (net.isIPv4(address)) {
    const int = ipv4ToInt(address);
    return BLOCKED_V4.some(([base, bits]) => inV4Range(int, base, bits));
  }
  if (net.isIPv6(address)) {
    // Expand ::ffff:a.b.c.d and ::ffff:7f00:1 forms.
    const lower = address.toLowerCase();
    const mapped = lower.match(/^::ffff:(.+)$/);
    if (mapped) {
      const tail = mapped[1];
      if (net.isIPv4(tail)) return isPrivateOrReservedIp(tail);
      const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hex) {
        const high = parseInt(hex[1], 16), low = parseInt(hex[2], 16);
        return isPrivateOrReservedIp(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
      }
    }
    try {
      const parsed = new URL(`http://[${lower}]/`);
      const normalized = parsed.hostname.replace(/^\[|\]$/g, '');
      const groups = expandIpv6(normalized);
      const first = groups[0];
      if (groups.every((g) => g === 0)) return true; // ::
      if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true; // ::1
      if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
      if ((first & 0xff00) === 0xff00) return true; // multicast
      if (first === 0x2001 && groups[1] === 0x0db8) return true; // documentation
      if ((first & 0xffc0) === 0x64) return true; // local-use NAT64 range (conservative)
      return false;
    } catch {
      return true;
    }
  }
  return true; // non-IP: treat as blocked if it ever reaches this helper
}

function expandIpv6(ip) {
  const [left, right] = ip.includes('::') ? ip.split('::') : [ip, null];
  const leftParts = left ? left.split(':') : [];
  const rightParts = right === null ? [] : (right ? right.split(':') : []);
  const missing = 8 - leftParts.length - rightParts.length;
  return [...leftParts, ...Array(Math.max(0, missing)).fill('0'), ...rightParts].slice(0, 8).map((g) => parseInt(g || '0', 16));
}

function isBlockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa');
}

export function validateRemoteUrl(rawUrl, { allowPrivateHosts = false } = {}) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new ReadingError(ErrorCode.INVALID_URL, 'URL 无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ReadingError(ErrorCode.BLOCKED_ADDRESS, `不支持的协议：${url.protocol}`);
  if (url.username || url.password) throw new ReadingError(ErrorCode.BLOCKED_ADDRESS, '拒绝带内嵌凭据的 URL');
  if (url.toString().length > 8192) throw new ReadingError(ErrorCode.INVALID_URL, 'URL 过长');
  if (!allowPrivateHosts) {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isBlockedHostname(host)) throw new ReadingError(ErrorCode.BLOCKED_ADDRESS, `默认禁止访问本机或内网主机：${host}`);
    if (net.isIP(host) && isPrivateOrReservedIp(host)) throw new ReadingError(ErrorCode.BLOCKED_ADDRESS, `默认禁止访问内网/保留地址：${host}`);
  }
  return url;
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_REQUEST_RETRIES = 4;
function trustedRootCertificates() {
  const certs = [];
  try {
    if (typeof tls.getCACertificates === 'function') {
      for (const type of ['default', 'system']) {
        try { certs.push(...tls.getCACertificates(type)); } catch { /* type unavailable on this runtime */ }
      }
    }
  } catch { /* fall back to Node's bundled roots */ }
  if (!certs.length) certs.push(...(tls.rootCertificates || []));
  return [...new Set(certs.filter(Boolean))];
}
const RETRYABLE_NETWORK_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_CONNECT', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'UND_ERR_HEADERS_TIMEOUT',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'EAI_AGAIN',
]);

function isRetryableNetworkError(error) {
  const cause = error?.cause;
  const code = String(cause?.code || error?.code || '');
  if (RETRYABLE_NETWORK_CODES.has(code)) return true;
  const message = String(cause?.message || error?.message || '');
  if (/cert|self.signed|unable to verify/i.test(message)) return false;
  return /connect timeout|other side closed|socket hang up|econnreset|econnrefused/i.test(message);
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input === 'string') {
    for (const line of input.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx > 0) out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

function lookupHeader(headers, name) {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === target) return v;
  return undefined;
}

export function detectCharset(bytes, contentType = '', preferred = '') {
  const normalize = (value) => {
    const v = String(value || '').trim().toLowerCase().replace(/^["']|["']$/g, '');
    if (!v) return '';
    if (['gb2312', 'gbk', 'x-gbk', 'gb_2312-80'].includes(v)) return 'gb18030';
    if (v === 'utf8') return 'utf-8';
    return v;
  };
  const pref = normalize(preferred);
  if (pref && iconv.encodingExists(pref)) return pref;
  const ct = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType || '');
  if (ct) {
    const cs = normalize(ct[1]);
    if (cs && iconv.encodingExists(cs)) return cs;
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
  const meta = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_\-]+)/i.exec(head);
  if (meta) {
    const cs = normalize(meta[1]);
    if (cs && iconv.encodingExists(cs)) return cs;
  }
  return 'utf-8';
}

export function decodeBody(bytes, contentType, preferred = '') {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const charset = detectCharset(buffer, contentType, preferred);
  if (charset === 'utf-8') return buffer.toString('utf8').replace(/^\uFEFF/, '');
  if (charset === 'utf-16le') return buffer.toString('utf16le').replace(/^\uFEFF/, '');
  try {
    return iconv.decode(buffer, charset).replace(/^\uFEFF/, '');
  } catch {
    return buffer.toString('utf8');
  }
}

export class HttpFetcher {
  constructor({ allowPrivateHosts = false, maxConcurrentRequests = 12, requestTimeoutMs = 20000, maxBytes = 8 * 1024 * 1024, requestRetries = 2 } = {}) {
    this.allowPrivateHosts = Boolean(allowPrivateHosts);
    this.defaultTimeoutMs = requestTimeoutMs;
    this.maxBytes = maxBytes;
    const parsedRetries = Math.trunc(Number(requestRetries));
    this.defaultRetries = Number.isFinite(parsedRetries) ? Math.max(0, Math.min(MAX_REQUEST_RETRIES, parsedRetries)) : 2;
    this.lookupCursor = new Map();
    this.globalSem = new Semaphore(maxConcurrentRequests);
    this.sourceSems = new Map();
    this.nextStartAt = new Map();
    this.dispatcher = new Agent({
      connections: 64,
      connect: {
        // Keep full certificate verification, but trust both Node's bundled
        // roots and the operating system store so sites chained to a locally
        // installed intermediate CA (common on Windows) can be validated.
        ca: trustedRootCertificates(),
        lookup: (hostname, options, callback) => {
          dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
            if (error) { callback(error); return; }
            const safe = (addresses || []).filter((entry) => this.allowPrivateHosts || !isPrivateOrReservedIp(entry.address));
            if (!safe.length) {
              callback(new ReadingError(ErrorCode.BLOCKED_ADDRESS, `地址解析结果全部属于内网或保留网段：${hostname}`));
              return;
            }
            // Rotate across resolved addresses on each new connection attempt so a
            // retry is not pinned to the same unhealthy CDN/edge IP as the first try.
            const rotated = this._rotateAddresses(hostname, safe);
            const eligible = options?.family === 4 ? rotated.filter((a) => a.family === 4)
              : options?.family === 6 ? rotated.filter((a) => a.family === 6)
              : rotated;
            const chosen = eligible[0];
            if (!chosen) { callback(new ReadingError(ErrorCode.BLOCKED_ADDRESS, `没有符合地址族的可用地址：${hostname}`)); return; }
            if (options?.all) callback(null, eligible.map((a) => ({ address: a.address, family: a.family })));
            else callback(null, chosen.address, chosen.family);
          });
        },
      },
    });
  }

  _rotateAddresses(hostname, addresses) {
    if (addresses.length < 2) return addresses;
    const key = String(hostname || '').toLowerCase();
    const start = (this.lookupCursor.get(key) || 0) % addresses.length;
    this.lookupCursor.set(key, (start + 1) % addresses.length);
    if (start === 0) return addresses;
    return addresses.slice(start).concat(addresses.slice(0, start));
  }

  configure({ allowPrivateHosts, maxConcurrentRequests, requestTimeoutMs } = {}) {
    if (typeof allowPrivateHosts === 'boolean') this.allowPrivateHosts = allowPrivateHosts;
    if (Number.isFinite(maxConcurrentRequests)) {
      const next = Number(maxConcurrentRequests);
      if (next !== this.globalSem.max) this.globalSem = new Semaphore(next);
    }
    if (Number.isFinite(requestTimeoutMs)) this.defaultTimeoutMs = Number(requestTimeoutMs);
  }

  async close() {
    await this.dispatcher.close().catch(() => {});
  }

  async _requestRaw(rawUrl, options = {}, collect = 'text') {
    const {
      method = 'GET', headers = {}, body = undefined, timeoutMs = this.defaultTimeoutMs,
      charset = '', sourceId = '', jar = null, onJarChange = null, maxBytes = this.maxBytes,
      signal: externalSignal, minIntervalMs = 0, maxRedirects = 5, sourceConcurrency = 4,
      retries = undefined,
    } = options;
    const methodUpper = String(method || 'GET').toUpperCase();
    const requestedRetries = retries === undefined
      ? (IDEMPOTENT_METHODS.has(methodUpper) ? this.defaultRetries : 0)
      : Math.trunc(Number(retries));
    const retryLimit = Number.isFinite(requestedRetries) ? Math.max(0, Math.min(MAX_REQUEST_RETRIES, requestedRetries)) : 0;
    const timeout = Math.max(1000, Number(timeoutMs) || this.defaultTimeoutMs);
    const timeoutSignal = AbortSignal.timeout(timeout);
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeoutSignal]) : timeoutSignal;
    const sourceKey = sourceId || '__global__';
    if (!this.sourceSems.has(sourceKey)) this.sourceSems.set(sourceKey, new Semaphore(sourceConcurrency));
    const sourceSem = this.sourceSems.get(sourceKey);
    return sourceSem.run(async () => this.globalSem.run(async () => {
      // Per-source start-rate gate (roughly respects Legado's concurrencyRate).
      if (minIntervalMs > 0) {
        const now = Date.now();
        const startAt = Math.max(now, this.nextStartAt.get(sourceKey) || 0);
        this.nextStartAt.set(sourceKey, startAt + minIntervalMs);
        if (startAt > now) await sleep(startAt - now, signal).catch(() => {});
      }
      let currentUrl = String(rawUrl);
      let currentMethod = methodUpper;
      let currentBody = body;
      const baseHeaders = { ...normalizeHeaders(headers) };
      if (!lookupHeader(baseHeaders, 'user-agent')) baseHeaders['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
      if (!lookupHeader(baseHeaders, 'accept')) baseHeaders.Accept = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8';
      if (!lookupHeader(baseHeaders, 'accept-language')) baseHeaders['Accept-Language'] = 'zh-CN,zh;q=0.9,en;q=0.7';

      for (let redirects = 0; redirects <= maxRedirects; redirects++) {
        const url = validateRemoteUrl(currentUrl, { allowPrivateHosts: this.allowPrivateHosts });
        const headersForRequest = { ...baseHeaders };
        if (jar) {
          const jarHeader = cookieHeaderForUrl(jar, url.toString());
          const manual = lookupHeader(headersForRequest, 'cookie');
          const merged = [jarHeader, manual].filter(Boolean).join('; ');
          if (merged) {
            for (const key of Object.keys(headersForRequest)) if (key.toLowerCase() === 'cookie') delete headersForRequest[key];
            headersForRequest.Cookie = merged;
          }
        }
        const init = { method: currentMethod, headers: headersForRequest, redirect: 'manual', signal, dispatcher: this.dispatcher };
        if (currentBody !== undefined && currentBody !== null && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          init.body = typeof currentBody === 'string' || Buffer.isBuffer(currentBody) ? currentBody : String(currentBody);
        }
        let response;
        let attempt = 0;
        try {
          while (true) {
            try {
              response = await undiciFetch(url.toString(), init);
              break;
            } catch (error) {
              if (!(error instanceof ReadingError) && !signal.aborted && attempt < retryLimit && isRetryableNetworkError(error)) {
                attempt += 1;
                const delay = Math.min(1500, 250 * attempt);
                await sleep(delay, signal).catch(() => {});
                if (signal.aborted) throw error;
                continue;
              }
              throw error;
            }
          }
        } catch (error) {
          if (signal.aborted) {
            if (timeoutSignal.aborted) throw new ReadingError(ErrorCode.TIMEOUT, `请求超时（${timeout}ms）`);
            throw new ReadingError(ErrorCode.NETWORK, '请求已取消');
          }
          if (error instanceof ReadingError) throw error;
          const cause = error?.cause?.code || error?.code || '';
          const causeMsg = error?.cause?.message || error?.message || '网络请求失败';
          if (String(cause).includes('CERT') || String(causeMsg).includes('certificate')) {
            throw new ReadingError(ErrorCode.NETWORK, `TLS 证书校验失败：${cause || causeMsg}`);
          }
          throw new ReadingError(ErrorCode.NETWORK, `网络请求失败：${cause ? `${cause} ` : ''}${causeMsg}`.trim());
        }
        const setCookies = typeof response.headers.getSetCookie === 'function'
          ? response.headers.getSetCookie()
          : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
        if (jar && setCookies.length && onJarChange) {
          const nextJar = updateCookieJar(jar, url.toString(), setCookies);
          await onJarChange(nextJar);
        }
        if (REDIRECT_STATUS.has(response.status)) {
          const location = response.headers.get('location');
          if (!location) throw new ReadingError(ErrorCode.HTTP_ERROR, `HTTP ${response.status} 重定向缺少 Location`);
          if (redirects === maxRedirects) throw new ReadingError(ErrorCode.HTTP_ERROR, '重定向次数过多');
          try { await response.body?.cancel(); } catch { /* ignore */ }
          const nextUrl = new URL(location, url);
          validateRemoteUrl(nextUrl.toString(), { allowPrivateHosts: this.allowPrivateHosts });
          if (response.status === 303 || ((response.status === 301 || response.status === 302) && currentMethod === 'POST')) {
            currentMethod = 'GET';
            currentBody = undefined;
            for (const key of Object.keys(baseHeaders)) if (['content-type', 'content-length'].includes(key.toLowerCase())) delete baseHeaders[key];
          }
          currentUrl = nextUrl.toString();
          continue;
        }
        const responseHeaders = {};
        for (const [key, value] of response.headers.entries()) responseHeaders[key.toLowerCase()] = value;
        const contentType = responseHeaders['content-type'] || '';
        const chunks = [];
        let size = 0;
        try {
          if (response.body) {
            const reader = response.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new ReadingError(ErrorCode.RESPONSE_TOO_LARGE, `响应超过大小上限（${Math.round(maxBytes / 1024)} KB）`);
              }
              chunks.push(Buffer.from(value));
            }
          }
        } catch (error) {
          if (error instanceof ReadingError) throw error;
          if (signal.aborted) {
            if (timeoutSignal.aborted) throw new ReadingError(ErrorCode.TIMEOUT, `读取响应超时（${timeout}ms）`);
            throw new ReadingError(ErrorCode.NETWORK, '读取响应已取消');
          }
          throw new ReadingError(ErrorCode.NETWORK, `读取响应失败：${error?.message || error}`);
        }
        const bytes = Buffer.concat(chunks, size);
        const result = {
          status: response.status, ok: response.ok, headers: responseHeaders, url: currentUrl,
          contentType, bytes, charset: detectCharset(bytes, contentType, charset),
        };
        if (collect === 'buffer') result.buffer = bytes;
        else {
          result.body = decodeBody(bytes, contentType, charset);
          result.bytesLength = bytes.length;
        }
        return result;
      }
      throw new ReadingError(ErrorCode.HTTP_ERROR, '重定向次数过多');
    }), signal);
  }

  async request(rawUrl, options = {}) {
    return this._requestRaw(rawUrl, options, 'text');
  }

  async requestBuffer(rawUrl, options = {}) {
    return this._requestRaw(rawUrl, options, 'buffer');
  }
}
