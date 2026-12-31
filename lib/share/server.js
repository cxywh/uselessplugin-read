// Loopback-only HTTP endpoint for the published share feature.
//
// Rooms are only browsable and readable inside the DSH plugin (分享台 → 广场),
// through the plugin panel API. This local server intentionally has NO public
// browser pages and never serves room snapshots, titles, access codes or hints:
// it only answers a health check for tunnel/portal monitoring, and every other
// path returns a static "plugin only" notice. Admin still happens through the
// DSH panel routes in lib/api.js, never through this server.

import http from 'node:http';

const NOTICE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>仅限插件内访问</title>
<style>
body { margin: 0; font-family: "Segoe UI", "Noto Sans SC", system-ui, sans-serif;
  background: #f6f4ef; color: #26241f; line-height: 1.85; }
.wrap { max-width: 560px; margin: 0 auto; padding: 64px 22px; }
h1 { margin: 0 0 12px; font-size: 22px; }
p { margin: 0 0 10px; color: #6d675b; }
@media (prefers-color-scheme: dark) {
  body { background: #201e1a; color: #d9d4c7; }
  p { color: #a29b8b; }
}
</style></head>
<body><div class="wrap">
<h1>文学分享台</h1>
<p>仅限 DSH 插件内访问。</p>
<p>请打开 DSH 的「无用插件-阅读」→「分享台」→「广场」，在插件内浏览和阅读房间；浏览器无法打开房间。</p>
</div></body></html>`;

function send(res, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  send(res, status, 'text/html; charset=utf-8', html);
}

// Ports blocked by browsers and WHATWG fetch(); never hand one out as the
// random share port.
const BLOCKED_PORTS = new Set([
  20, 21, 23, 25, 53, 67, 69, 80, 110, 119, 123, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 994, 995, 1719, 1720, 1723, 1883, 2049, 3659, 4045, 4190,
  5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export class ShareServer {
  // `rooms` is accepted for backward compatibility with callers, but this
  // server no longer reads it: room content is served only by the plugin API.
  constructor({ rooms, port = 0, host = '127.0.0.1' }) {
    this.rooms = rooms;
    this.requestedPort = port;
    this.host = host;
    this.server = null;
    this.port = null;
  }

  async start() {
    if (this.server) return this;
    const createServer = () => http.createServer((req, res) => {
      try { this.handle(req, res); } catch {
        send(res, 500, 'text/plain; charset=utf-8', 'Internal Server Error');
      }
    });
    // With port 0 the OS picks an ephemeral port; if it lands on a blocked
    // port, close and try again until an unblocked one is assigned.
    for (let attempt = 0; ; attempt += 1) {
      const server = createServer();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(this.requestedPort, this.host, () => resolve());
      });
      const port = server.address().port;
      if (this.requestedPort !== 0 || !BLOCKED_PORTS.has(port) || attempt >= 8) {
        this.server = server;
        this.port = port;
        break;
      }
      await new Promise((resolve) => server.close(resolve));
    }
    return this;
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(() => resolve()));
    this.port = null;
  }

  get baseUrl() {
    return this.port ? `http://127.0.0.1:${this.port}` : '';
  }

  handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const method = req.method || 'GET';
    if (url.pathname === '/health') {
      return send(res, 200, 'text/plain; charset=utf-8', 'ok');
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return send(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }
    return sendHtml(res, 403, NOTICE);
  }
}
