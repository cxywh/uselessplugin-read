import crypto from 'node:crypto';
import { ErrorCode, ReadingError } from './errors.js';

export function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

export function shortHash(text, length = 16) {
  return sha256(text).slice(0, length);
}

export function nowIso() {
  return new Date().toISOString();
}

export function randomId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function clampInt(value, lo, hi, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.trunc(n)));
}

export function truncate(text, max, suffix = '…') {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, truncated: false };
  return { text: s.slice(0, Math.max(0, max - suffix.length)) + suffix, truncated: true };
}

export function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function resolveUrl(url, base) {
  const raw = String(url ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw, base || undefined).toString();
  } catch {
    throw new ReadingError(ErrorCode.INVALID_URL, `无法解析地址：${raw.slice(0, 200)}`);
  }
}

// An opaque, URL-safe reference for a search/detail result. Tools use it so callers
// never have to assemble sourceId/bookUrl pairs by hand.
export function encodeBookRef(sourceId, bookUrl) {
  return 'br1.' + Buffer.from(JSON.stringify({ s: sourceId, u: bookUrl }), 'utf8').toString('base64url');
}

export function decodeBookRef(ref) {
  const value = String(ref || '');
  if (!value.startsWith('br1.')) throw new ReadingError(ErrorCode.BAD_REQUEST, 'bookRef 无效');
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(4), 'base64url').toString('utf8'));
    if (typeof parsed?.s !== 'string' || typeof parsed?.u !== 'string' || parsed.u.length > 8192) throw new Error('shape');
    return { sourceId: parsed.s, bookUrl: parsed.u };
  } catch {
    throw new ReadingError(ErrorCode.BAD_REQUEST, 'bookRef 无法解析');
  }
}

export function bookIdFor(sourceId, bookUrl) {
  return 'bk_' + shortHash(`${sourceId}\n${bookUrl}`, 20);
}

export function chapterIdFor(bookId, chapterUrl, index = 0) {
  return 'ch_' + shortHash(`${bookId}\n${chapterUrl || index}`, 20);
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('aborted'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

export function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout?.() ?? new ReadingError(ErrorCode.TIMEOUT, `操作超过 ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  async function run() {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}

export class Semaphore {
  constructor(max = 1) {
    this.max = Math.max(1, max);
    this.active = 0;
    this.queue = [];
  }
  async acquire(signal) {
    if (signal?.aborted) throw signal.reason || new Error('aborted');
    if (this.active < this.max) {
      this.active++;
      return this.release.bind(this);
    }
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal, onAbort: null };
      if (signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason || new Error('aborted'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }
  release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      next.signal?.removeEventListener?.('abort', next.onAbort);
      this.active++;
      next.resolve(this.release.bind(this));
    }
  }
  async run(fn, signal) {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function cleanText(value, { keepNewlines = false } = {}) {
  let s = String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00a0/g, ' ');
  if (!keepNewlines) s = s.replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, ' ');
  else s = s.split('\n').map((line) => line.replace(/[ \t\f\v]+/g, ' ').trimEnd()).join('\n');
  return s.trim();
}

export function safeJsonParse(text, fallback = undefined) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
