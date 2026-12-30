// Nested HTTP worker used by the synchronous Legado JS worker.
// The parent blocks on Atomics.wait while this worker performs an async HTTP request
// with the shared HttpFetcher (SSRF checks, redirects, cookies, decompression, size limits).
import { workerData } from 'node:worker_threads';
import net from 'node:net';
import dns from 'node:dns/promises';
import { HttpFetcher, validateRemoteUrl, isPrivateOrReservedIp } from '../net.js';
import { errorFromUnknown, toPublicError } from '../errors.js';

const { sab, capacity, request, network } = workerData;
const ctrl = new Int32Array(sab, 0, 2);
const out = new Uint8Array(sab, 8, capacity);

function finish(status, value) {
  let text = '';
  try { text = JSON.stringify(status === 1 ? { ok: true, value } : { ok: false, error: value }); } catch (error) {
    text = JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: `无法序列化脚本运行结果：${error?.message || error}` } });
  }
  let bytes = Buffer.from(text, 'utf8');
  if (bytes.length > capacity) {
    bytes = Buffer.from(JSON.stringify({ ok: false, error: { code: 'RESPONSE_TOO_LARGE', message: '脚本网络响应超过共享缓冲区上限' } }), 'utf8');
  }
  out.set(bytes, 0);
  Atomics.store(ctrl, 1, bytes.length);
  Atomics.store(ctrl, 0, status);
  Atomics.notify(ctrl, 0);
}

(async () => {
  if (request.kind === 'tcp') {
    try {
      const host = String(request.host || '').trim();
      const port = Number(request.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        finish(0, { code: 'INVALID_URL', message: '无效的 TCP 主机或端口' });
        return;
      }
      const allowPrivateHosts = Boolean(network?.allowPrivateHosts);
      const hostForUrl = net.isIPv6(host) && !host.startsWith('[') ? `[${host}]` : host;
      try {
        validateRemoteUrl(`http://${hostForUrl}:${port}`, { allowPrivateHosts });
      } catch (error) {
        finish(0, { code: error?.code || 'BLOCKED_ADDRESS', message: error?.message || '禁止访问该 TCP 地址' });
        return;
      }
      let addresses;
      if (net.isIP(host)) addresses = [{ address: host, family: net.isIP(host) }];
      else {
        try { addresses = await dns.lookup(host, { all: true, verbatim: true }); }
        catch (error) { finish(0, { code: 'NETWORK', message: `无法解析 TCP 主机 ${host}：${error?.message || error}` }); return; }
      }
      const safe = (addresses || []).filter((entry) => allowPrivateHosts || !isPrivateOrReservedIp(entry.address));
      if (!safe.length) {
        finish(0, { code: 'BLOCKED_ADDRESS', message: `默认禁止访问内网/保留地址：${host}` });
        return;
      }
      const timeoutMs = Math.max(100, Math.min(Number(request.timeoutMs) || 5000, Number(network?.requestTimeoutMs) || 20000));
      const started = Date.now();
      let lastError = null;
      for (const entry of safe) {
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) break;
        try {
          const localPort = await new Promise((resolve, reject) => {
            const socket = net.connect({ host: entry.address, port });
            const timer = setTimeout(() => {
              socket.destroy();
              const timeout = new Error('connect timeout');
              timeout.code = 'ETIMEDOUT';
              reject(timeout);
            }, remaining);
            socket.once('connect', () => {
              clearTimeout(timer);
              const local = socket.localPort;
              socket.destroy();
              resolve(local);
            });
            socket.once('error', (error) => {
              clearTimeout(timer);
              socket.destroy();
              reject(error);
            });
          });
          finish(1, { ok: true, address: entry.address, family: entry.family, localPort, latencyMs: Date.now() - started });
          return;
        } catch (error) { lastError = error; }
      }
      finish(0, { code: 'NETWORK', message: `TCP 连接 ${host}:${port} 失败：${lastError?.message || lastError || 'timeout'}` });
    } catch (error) {
      const normalized = errorFromUnknown(error);
      finish(0, { code: normalized.code || 'NETWORK', message: normalized.message });
    }
    return;
  }
  const fetcher = new HttpFetcher({
    allowPrivateHosts: Boolean(network?.allowPrivateHosts),
    maxConcurrentRequests: 4,
    requestTimeoutMs: Number(network?.requestTimeoutMs) || 20000,
    maxBytes: Number(network?.maxBytes) || 8 * 1024 * 1024,
  });
  try {
    let latestJar = request.options?.jar ?? [];
    const options = {
      ...(request.options || {}),
      sourceId: request.sourceId || request.options?.sourceId || '',
      jar: latestJar,
      onJarChange: async (next) => { latestJar = next; },
    };
    const result = await fetcher.request(request.url, options);
    const headers = {};
    for (const [key, value] of Object.entries(result.headers || {})) {
      if (['set-cookie', 'transfer-encoding', 'connection', 'content-encoding', 'content-length'].includes(key)) continue;
      headers[key] = value;
    }
    finish(1, {
      status: result.status, ok: result.ok, url: result.url, headers,
      body: result.body, contentType: result.contentType || '', charset: result.charset || '',
      bytesLength: result.bytesLength || 0, jar: latestJar,
    });
  } catch (error) {
    const normalized = errorFromUnknown(error);
    finish(0, { code: normalized.code || 'NETWORK', message: normalized.message, details: toPublicError(normalized).details });
  } finally {
    await fetcher.close().catch(() => {});
  }
})().catch((error) => {
  finish(0, { code: 'INTERNAL', message: String(error?.message || error) });
});
