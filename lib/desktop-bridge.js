// Host-side client for the DSH Desktop embedded-browser bridge.
//
// The desktop main process writes a small discovery file into the plugin data
// directory while it is running.  This client reads that file synchronously
// (so UI bootstrap can display bridge availability without blocking), then
// talks to the loopback RPC server with the per-process bearer token.

import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, ReadingError } from './errors.js';

const BRIDGE_UNAVAILABLE_MESSAGE = '未检测到 DSH Desktop 桌面桥。请确认使用 DSH 桌面端并重启应用以加载阅读桥，或先在“设置”中保持浏览器会话关闭。';
const ALLOWED_ERROR_CODES = new Set(Object.values(ErrorCode));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function abortError() {
  return new ReadingError(ErrorCode.TIMEOUT, '浏览器请求已取消或超时');
}

function waitForAbort(signal) {
  if (!signal) return new Promise(() => {});
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class DesktopBridgeClient {
  constructor({ dataDir, discoveryPath, requestTimeoutMs = 60_000, fetchImpl = fetch } = {}) {
    if (!dataDir && !discoveryPath) throw new TypeError('DesktopBridgeClient requires dataDir');
    this.discoveryPath = discoveryPath || path.join(dataDir, 'desktop-bridge.json');
    this.requestTimeoutMs = requestTimeoutMs;
    this.fetchImpl = fetchImpl;
    this._discovery = null;
    this._discoveryStamp = '';
    this._queue = Promise.resolve();
  }

  _readDiscovery() {
    let stat;
    try { stat = fs.statSync(this.discoveryPath); } catch {
      this._discovery = null;
      this._discoveryStamp = '';
      return null;
    }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (this._discovery && this._discoveryStamp === stamp) return this._discovery;
    this._discoveryStamp = stamp;
    try {
      const raw = JSON.parse(fs.readFileSync(this.discoveryPath, 'utf8'));
      if (!raw || raw.protocolVersion !== 1) { this._discovery = null; return null; }
      if (!Number.isInteger(raw.port) || raw.port <= 0 || raw.port > 65535) { this._discovery = null; return null; }
      if (typeof raw.token !== 'string' || raw.token.length < 32) { this._discovery = null; return null; }
      this._discovery = {
        protocolVersion: 1,
        port: raw.port,
        token: raw.token,
        pid: Number(raw.pid) || 0,
        platform: String(raw.platform || ''),
        version: String(raw.version || ''),
        startedAt: String(raw.startedAt || ''),
      };
      return this._discovery;
    } catch {
      this._discovery = null;
      return null;
    }
  }

  status() {
    const info = this._readDiscovery();
    if (!info) {
      return { available: false, platform: '', version: '', message: BRIDGE_UNAVAILABLE_MESSAGE };
    }
    if (info.pid && !isPidAlive(info.pid)) {
      return { available: false, platform: info.platform, version: info.version, message: '桌面桥进程已退出，请重启 DSH Desktop 后再启用浏览器会话。' };
    }
    return { available: true, platform: info.platform, version: info.version, message: '' };
  }

  _mapBridgeError(code, message) {
    const rawCode = String(code || '').toUpperCase();
    if (rawCode === 'BRIDGE_NOT_READY' || rawCode === 'UNAUTHORIZED' || rawCode === 'FORBIDDEN' || rawCode === 'HOST_ERROR') {
      return new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, message || BRIDGE_UNAVAILABLE_MESSAGE);
    }
    if (rawCode === 'USER_ACTION_REQUIRED') return new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, message || '该操作需要用户在 DSH 窗口中进行');
    if (ALLOWED_ERROR_CODES.has(rawCode)) return new ReadingError(rawCode, message || '桌面桥操作失败');
    return new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, message || '桌面桥操作失败');
  }

  async _rpc(route, body, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    const info = this._readDiscovery();
    if (!info) throw new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, BRIDGE_UNAVAILABLE_MESSAGE);
    if (info.pid && !isPidAlive(info.pid)) {
      throw new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, '桌面桥进程已退出，请重启 DSH Desktop 后再试。');
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signalToUse = signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([timeoutSignal, signal]) : (signal || timeoutSignal);
    const headers = { accept: 'application/json', authorization: `Bearer ${info.token}` };
    const init = { method: body === undefined ? 'GET' : 'POST', headers, signal: signalToUse };
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    let payload = null;
    try {
      response = await this.fetchImpl(`http://127.0.0.1:${info.port}${route}`, init);
      try { payload = await response.json(); } catch { payload = null; }
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || signal?.aborted) throw abortError();
      throw new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, `桌面桥未响应：${error?.message || error}`);
    }
    if (!response.ok || !payload || payload.ok !== true) {
      const failure = payload?.error || {};
      throw this._mapBridgeError(failure.code, failure.message);
    }
    return payload.value !== undefined ? payload.value : payload;
  }

  _enqueue(task, signal) {
    const previous = this._queue;
    let release;
    this._queue = new Promise((resolve) => { release = resolve; });
    return (async () => {
      const aborted = await Promise.race([
        previous.catch(() => {}).then(() => false),
        waitForAbort(signal).then(() => true),
      ]);
      if (aborted || signal?.aborted) {
        release();
        throw abortError();
      }
      try {
        return await task();
      } finally {
        release();
      }
    })();
  }

  /**
   * Execute one request through the source's persistent embedded browser.
   * Calls are serialised because the desktop bridge keeps a single visible
   * WebContentsView at a time; concurrent multi-source searches therefore
   * visit WebView sources one after another while normal HTTP sources still
   * run in parallel.
   */
  browserFetch(spec, source, { stage = 'request', signal } = {}) {
    if (!spec || typeof spec.url !== 'string' || !spec.url.trim()) {
      return Promise.reject(new ReadingError(ErrorCode.INVALID_URL, 'WebView 请求缺少地址'));
    }
    const sourceId = String(source?.id || '').trim();
    if (!sourceId) return Promise.reject(new ReadingError(ErrorCode.BAD_REQUEST, 'WebView 请求缺少书源 ID'));
    return this._enqueue(async () => {
      if (signal?.aborted) throw abortError();
      const value = await this._rpc('/fetch', {
        sourceId,
        url: spec.url,
        method: String(spec.method || 'GET').toUpperCase(),
        headers: spec.headers || {},
        webJs: String(spec.webJs || ''),
        delayMs: Number(spec.webViewDelayTime || 0),
        timeoutMs: Number(spec.timeoutMs) || 25_000,
        stage,
      }, { timeoutMs: 70_000, signal });
      if (!value || typeof value.body !== 'string') throw new ReadingError(ErrorCode.BROWSER_UNAVAILABLE, '桌面桥返回了无效的页面快照');
      return {
        url: String(value.url || spec.url),
        body: value.body,
        headers: value.headers && typeof value.headers === 'object' ? value.headers : {},
        status: Number(value.status) || 200,
      };
    }, signal);
  }

  async clearPartition(sourceId) {
    const id = String(sourceId || '').trim();
    if (!id) throw new ReadingError(ErrorCode.BAD_REQUEST, '缺少书源 ID');
    await this._rpc('/session/clear', { sourceId: id }, { timeoutMs: 20_000 });
  }

  async closeActive() {
    try {
      await this._rpc('/view/close', {}, { timeoutMs: 5_000 });
    } catch {
      // Closing a view is best-effort (for example when the user has already
      // quit the desktop app or disabled the bridge).
    }
  }
}

export default DesktopBridgeClient;
