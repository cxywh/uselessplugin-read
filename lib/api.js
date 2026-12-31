// HTTP surface of the reading plugin. Every route is same-origin / same-host;
// mutating browser requests from another origin are rejected even though no CORS
// headers are ever sent.

import { API_PREFIX } from './service.js';
import { ErrorCode, ReadingError, toPublicError } from './errors.js';
import { validateAiMessages } from './ai.js';

const SMALL_BODY = 256 * 1024;
const LARGE_BODY = 10 * 1024 * 1024;

const API_ROUTES = [
  '/bootstrap', '/settings', '/sources/import', '/sources/import-url', '/sources/export',
  '/source', '/source/trust', '/source/test', '/source/clear-cookies', '/source/session', '/source/raw',
  '/search', '/search/stream', '/book', '/toc', '/read', '/shelf/add', '/shelf/remove', '/shelf/refresh',
  '/progress', '/current', '/annotations', '/appearance', '/ai/status', '/ai/chat', '/image', '/media',
  '/share/status', '/share/docs', '/share/doc', '/share/rooms', '/share/room', '/share/room/publish', '/share/room/offline', '/share/server', '/share/remote/sync', '/share/remote/register',
  '/share/discover', '/share/discover/room', '/share/discover/interactions', '/share/discover/like', '/share/discover/comment', '/share/discover/comment/delete',
];

const ROUTE_METHODS = {
  '/bootstrap': ['GET'],
  '/settings': ['GET', 'PATCH'],
  '/sources/import': ['POST'],
  '/sources/import-url': ['POST'],
  '/sources/export': ['GET'],
  '/source': ['GET', 'PATCH', 'DELETE'],
  '/source/trust': ['POST'],
  '/source/test': ['POST'],
  '/source/clear-cookies': ['POST'],
  '/source/session': ['POST'],
  '/source/raw': ['GET'],
  '/search': ['POST'],
  '/search/stream': ['POST'],
  '/book': ['POST'],
  '/toc': ['POST'],
  '/read': ['POST'],
  '/shelf/add': ['POST'],
  '/shelf/remove': ['POST'],
  '/shelf/refresh': ['POST'],
  '/progress': ['POST'],
  '/current': ['POST'],
  '/annotations': ['GET', 'POST', 'PATCH', 'DELETE'],
  '/appearance': ['GET', 'PATCH'],
  '/ai/status': ['GET'],
  '/ai/chat': ['POST'],
  '/image': ['GET'],
  '/media': ['GET'],
  '/share/status': ['GET'],
  '/share/docs': ['GET', 'POST'],
  '/share/doc': ['GET', 'PATCH', 'DELETE'],
  '/share/rooms': ['GET', 'POST'],
  '/share/room': ['GET', 'PATCH', 'DELETE'],
  '/share/room/publish': ['POST'],
  '/share/room/offline': ['POST'],
  '/share/server': ['POST'],
  '/share/remote/sync': ['POST'],
  '/share/remote/register': ['POST'],
  '/share/discover': ['GET'],
  '/share/discover/room': ['GET'],
  '/share/discover/interactions': ['GET'],
  '/share/discover/like': ['POST'],
  '/share/discover/comment': ['POST'],
  '/share/discover/comment/delete': ['POST'],
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendImage(res, buffer, contentType) {
  res.writeHead(200, {
    'content-type': contentType || 'application/octet-stream',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'content-length': buffer.length,
  });
  res.end(buffer);
}

function sendMedia(res, media) {
  const status = media.status === 206 ? 206 : 200;
  const headers = {
    'content-type': media.contentType || 'application/octet-stream',
    'cache-control': 'private, max-age=3600',
    'x-content-type-options': 'nosniff',
    'accept-ranges': media.acceptRanges || 'bytes',
    'content-length': media.buffer.length,
  };
  if (status === 206 && media.contentRange) headers['content-range'] = media.contentRange;
  res.writeHead(status, headers);
  res.end(media.buffer);
}

export function statusForCode(code) {
  if (code === ErrorCode.BAD_REQUEST || code === ErrorCode.INVALID_SOURCE || code === ErrorCode.INVALID_URL
    || code === ErrorCode.RULE_MISSING || code === ErrorCode.PARSE_ERROR || code === ErrorCode.EMPTY_CONTENT
    || code === ErrorCode.NO_TOC || code === ErrorCode.NO_RESULTS) return 400;
  if (code === ErrorCode.NOT_FOUND || code === ErrorCode.SOURCE_NOT_FOUND) return 404;
  if (code === ErrorCode.CONFLICT) return 409;
  if (code === ErrorCode.IMPORT_TOO_LARGE || code === ErrorCode.RESPONSE_TOO_LARGE) return 413;
  if (code === ErrorCode.SCRIPT_TRUST_REQUIRED || code === ErrorCode.SOURCE_DISABLED || code === ErrorCode.SOURCE_UNSUPPORTED
    || code === ErrorCode.SOURCE_NAV_ONLY || code === ErrorCode.SCRIPT_UNSUPPORTED || code === ErrorCode.SCRIPT_MEMORY) return 403;
  if (code === ErrorCode.LOGIN_REQUIRED || code === ErrorCode.NOT_ENTITLED || code === ErrorCode.LOCKED_CHAPTER) return 403;
  if (code === ErrorCode.BROWSER_UNAVAILABLE || code === ErrorCode.BROWSER_NEEDED) return 503;
  if (code === ErrorCode.AI_UNAVAILABLE) return 503;
  if (code === ErrorCode.AI_ERROR) return 502;
  if (code === ErrorCode.TIMEOUT || code === ErrorCode.SCRIPT_TIMEOUT) return 504;
  if (code === ErrorCode.NETWORK || code === ErrorCode.HTTP_ERROR || code === ErrorCode.BLOCKED_ADDRESS) return 502;
  if (code === ErrorCode.INTERNAL) return 500;
  return 400;
}

function sendError(res, error) {
  const pub = toPublicError(error);
  sendJson(res, statusForCode(pub.code), { ok: false, error: pub });
}

async function readJsonBody(req, limit = SMALL_BODY) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new ReadingError(ErrorCode.BAD_REQUEST, '请求内容过大');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) throw new ReadingError(ErrorCode.BAD_REQUEST, '请求内容过大');
    chunks.push(buf);
  }
  if (!chunks.length) return {};
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ReadingError(ErrorCode.BAD_REQUEST, '请求内容不是合法的 JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ReadingError(ErrorCode.BAD_REQUEST, '请求体必须是 JSON 对象');
  return parsed;
}

function sameOriginAllowed(req) {
  const site = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site') return false;
  const origin = req.headers?.origin;
  if (!origin) return true; // non-browser local clients and tests
  try {
    const o = new URL(origin);
    const host = String(req.headers?.host || '').toLowerCase();
    if (!host) return false;
    return o.host.toLowerCase() === host;
  } catch { return false; }
}

function requireId(value, field = 'id') {
  const id = String(value ?? '').trim();
  if (!id) throw new ReadingError(ErrorCode.BAD_REQUEST, `缺少 ${field}`);
  return id;
}

async function dispatch(service, route, req, res, url) {
  const method = String(req.method || 'GET').toUpperCase();
  if (!ROUTE_METHODS[route]) throw new ReadingError(ErrorCode.NOT_FOUND, '未知的阅读接口');
  if (!ROUTE_METHODS[route].includes(method)) {
    sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: `该接口不支持 ${method}` } }, { allow: ROUTE_METHODS[route].join(', ') });
    return;
  }
  if (method !== 'GET' && !sameOriginAllowed(req)) {
    throw new ReadingError(ErrorCode.BAD_REQUEST, '拒绝跨站写入请求');
  }
  if (route === '/bootstrap') { sendJson(res, 200, { ok: true, ...(await service.bootstrap()) }); return; }
  if (route === '/settings') {
    if (method === 'GET') { sendJson(res, 200, { ok: true, settings: service._settings(), desktop: service._bridgeStatus() }); return; }
    const body = await readJsonBody(req, SMALL_BODY);
    const settings = await service.updateSettings(body);
    sendJson(res, 200, { ok: true, settings, desktop: service._bridgeStatus(), bootstrap: await service.bootstrap() });
    return;
  }
  if (route === '/sources/import') {
    const body = await readJsonBody(req, LARGE_BODY);
    const payload = body.payload !== undefined ? body.payload : body.text !== undefined ? body.text : body.raw;
    const result = await service.importSources(payload, { mode: body.mode === 'overwrite' ? 'overwrite' : 'skip', sourceLabel: body.sourceLabel || '' });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/sources/import-url') {
    const body = await readJsonBody(req, SMALL_BODY);
    const result = await service.importSourceUrl(body.url, { mode: body.mode === 'overwrite' ? 'overwrite' : 'skip' });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/sources/export') {
    sendJson(res, 200, { ok: true, ...(await service.exportSources()) });
    return;
  }
  if (route === '/source') {
    if (method === 'GET') { sendJson(res, 200, { ok: true, source: await service.getSourceDetail(requireId(url.searchParams.get('id'))) }); return; }
    if (method === 'PATCH') {
      const body = await readJsonBody(req, SMALL_BODY);
      const source = await service.updateSource(requireId(body.id), body);
      sendJson(res, 200, { ok: true, source, bootstrap: await service.bootstrap() });
      return;
    }
    if (method === 'DELETE') {
      const body = await readJsonBody(req, SMALL_BODY);
      const result = await service.deleteSource(requireId(body.id));
      sendJson(res, 200, { ok: true, ...result, bootstrap: await service.bootstrap() });
      return;
    }
  }
  if (route === '/source/trust') {
    const body = await readJsonBody(req, SMALL_BODY);
    const source = await service.setSourceTrust(requireId(body.id), Boolean(body.trusted));
    sendJson(res, 200, { ok: true, source, bootstrap: await service.bootstrap() });
    return;
  }
  if (route === '/source/test') {
    const body = await readJsonBody(req, SMALL_BODY);
    const out = await service.testSource(requireId(body.id), body.keyword);
    sendJson(res, 200, { ok: true, source: out.source, result: out.result, bootstrap: await service.bootstrap() });
    return;
  }
  if (route === '/source/clear-cookies') {
    const body = await readJsonBody(req, SMALL_BODY);
    const cleared = await service.clearSourceSession(requireId(body.id));
    sendJson(res, 200, { ok: true, ...cleared });
    return;
  }
  if (route === '/source/session') {
    const body = await readJsonBody(req, SMALL_BODY);
    const out = await service.importSourceSession(requireId(body.id), body.cookies);
    sendJson(res, 200, { ok: true, session: out.session, source: out.source, cookieCount: out.cookieCount });
    return;
  }
  if (route === '/source/raw') {
    const source = await service.getSourceDetail(requireId(url.searchParams.get('id')));
    sendJson(res, 200, { ok: true, rawText: source.rawText, sourceId: source.id, sourceName: source.sourceName });
    return;
  }
  if (route === '/search') {
    const body = await readJsonBody(req, SMALL_BODY);
    const out = await service.search(body.keyword, { sourceIds: body.sourceIds, categories: body.categories, page: body.page, limit: body.limit });
    sendJson(res, 200, { ok: true, ...out });
    return;
  }
  if (route === '/search/stream') {
    const body = await readJsonBody(req, SMALL_BODY);
    await service.init();
    const prepared = service.prepareSearch(body.keyword, { sourceIds: body.sourceIds, categories: body.categories, page: body.page, limit: body.limit });
    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        try { controller.abort(); } catch { /* ignore */ }
      }
    });
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-accel-buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const write = (event) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try { res.write(`${JSON.stringify(event)}\n`); } catch {
        closed = true;
        try { controller.abort(); } catch { /* ignore */ }
      }
    };
    try {
      await service.runSearch(prepared, write, controller.signal);
    } catch (error) {
      write({ type: 'error', error: toPublicError(error) });
    }
    if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch { /* ignore */ }
    }
    return;
  }
  if (route === '/book') {
    const body = await readJsonBody(req, SMALL_BODY);
    const book = await service.getBook(body);
    sendJson(res, 200, { ok: true, book });
    return;
  }
  if (route === '/toc') {
    const body = await readJsonBody(req, SMALL_BODY);
    const toc = await service.getToc(body);
    sendJson(res, 200, { ok: true, toc });
    return;
  }
  if (route === '/read') {
    const body = await readJsonBody(req, SMALL_BODY);
    const out = await service.readChapter(body);
    sendJson(res, 200, { ok: true, ...out });
    return;
  }
  if (route === '/shelf/add') {
    const body = await readJsonBody(req, SMALL_BODY);
    const out = await service.addToShelf(body);
    sendJson(res, 200, { ok: true, ...out });
    return;
  }
  if (route === '/shelf/remove') {
    const body = await readJsonBody(req, SMALL_BODY);
    sendJson(res, 200, { ok: true, ...(await service.removeFromShelf(requireId(body.bookId, 'bookId'))) });
    return;
  }
  if (route === '/shelf/refresh') {
    const body = await readJsonBody(req, SMALL_BODY);
    sendJson(res, 200, { ok: true, ...(await service.refreshBook(requireId(body.bookId, 'bookId'))) });
    return;
  }
  if (route === '/progress') {
    const body = await readJsonBody(req, SMALL_BODY);
    const bookId = requireId(body.bookId, 'bookId');
    const out = await service.saveProgress(bookId, body);
    let currentBookId = out.currentBookId;
    try { currentBookId = (await service.setCurrentBook(bookId)).currentBookId; } catch { /* progress already saved */ }
    sendJson(res, 200, { ok: true, item: out.item, currentBookId, shelf: service.listShelf() });
    return;
  }
  if (route === '/current') {
    const body = await readJsonBody(req, SMALL_BODY);
    sendJson(res, 200, { ok: true, ...(await service.setCurrentBook(String(body.bookId || ''))) });
    return;
  }
  if (route === '/annotations') {
    await service.init();
    if (method === 'GET') {
      const bookId = requireId(url.searchParams.get('bookId'), 'bookId');
      const rawChapter = url.searchParams.get('chapterIndex');
      const annotations = service.listAnnotations({
        bookId,
        ...(rawChapter !== null && rawChapter !== '' ? { chapterIndex: rawChapter } : {}),
      });
      sendJson(res, 200, { ok: true, annotations });
      return;
    }
    const body = await readJsonBody(req, SMALL_BODY);
    if (method === 'POST') {
      sendJson(res, 200, { ok: true, annotation: await service.createAnnotation(body) });
      return;
    }
    if (method === 'PATCH') {
      sendJson(res, 200, { ok: true, annotation: await service.updateAnnotation(requireId(body.id), body) });
      return;
    }
    const result = await service.deleteAnnotation(requireId(body.id));
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/appearance') {
    await service.init();
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, appearance: service.getAppearance() });
      return;
    }
    const body = await readJsonBody(req, SMALL_BODY);
    let appearance;
    if (body.reset === true) appearance = await service.resetAppearance();
    else appearance = await service.updateAppearance(body.appearance && typeof body.appearance === 'object' && !Array.isArray(body.appearance) ? body.appearance : body);
    sendJson(res, 200, { ok: true, appearance, bootstrap: await service.bootstrap() });
    return;
  }
  if (route === '/ai/status') {
    sendJson(res, 200, { ok: true, ...service.aiStatus() });
    return;
  }
  if (route === '/ai/chat') {
    const body = await readJsonBody(req, SMALL_BODY);
    await service.init();
    const status = service.aiStatus();
    if (!status.available) throw new ReadingError(ErrorCode.AI_UNAVAILABLE, status.message || '阅读助手当前不可用');
    validateAiMessages(body.messages);
    const controller = new AbortController();
    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) {
        closed = true;
        try { controller.abort(); } catch { /* ignore */ }
      }
    });
    res.writeHead(200, {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-accel-buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    const write = (event) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try { res.write(`${JSON.stringify(event)}\n`); } catch {
        closed = true;
        try { controller.abort(); } catch { /* ignore */ }
      }
    };
    try {
      await service.aiChat(body, { onEvent: write, signal: controller.signal });
    } catch (error) {
      write({ type: 'error', error: toPublicError(error) });
    }
    if (!res.writableEnded && !res.destroyed) {
      try { res.end(); } catch { /* ignore */ }
    }
    return;
  }
  if (route === '/image') {
    const image = await service.fetchImage(url.searchParams.get('url'), url.searchParams.get('sourceId') || '');
    sendImage(res, image.buffer, image.contentType);
    return;
  }
  if (route === '/media') {
    const media = await service.fetchMedia(
      url.searchParams.get('url'),
      url.searchParams.get('sourceId') || '',
      String(req.headers.range || ''),
    );
    sendMedia(res, media);
    return;
  }
  if (route === '/share/status') {
    await service.init();
    sendJson(res, 200, { ok: true, share: service.shareStatus() });
    return;
  }
  if (route === '/share/docs') {
    await service.init();
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, docs: service.shareDocList(), share: service.shareStatus() });
      return;
    }
    const body = await readJsonBody(req, LARGE_BODY);
    sendJson(res, 200, { ok: true, doc: await service.shareDocCreate(body), share: service.shareStatus() });
    return;
  }
  if (route === '/share/doc') {
    await service.init();
    if (method === 'GET') {
      const doc = service.shareDocGet(requireId(url.searchParams.get('id')));
      if (!doc) throw new ReadingError(ErrorCode.NOT_FOUND, '文档不存在');
      sendJson(res, 200, { ok: true, doc, share: service.shareStatus() });
      return;
    }
    const body = await readJsonBody(req, LARGE_BODY);
    const id = requireId(url.searchParams.get('id') || body.id);
    if (method === 'PATCH') {
      sendJson(res, 200, { ok: true, doc: await service.shareDocUpdate(id, body), share: service.shareStatus() });
      return;
    }
    sendJson(res, 200, { ok: true, ...(await service.shareDocRemove(id)) });
    return;
  }
  if (route === '/share/rooms') {
    await service.init();
    if (method === 'GET') {
      sendJson(res, 200, { ok: true, rooms: service.shareRoomList(), share: service.shareStatus() });
      return;
    }
    const body = await readJsonBody(req, LARGE_BODY);
    sendJson(res, 200, { ok: true, room: await service.shareRoomCreate(body), share: service.shareStatus() });
    return;
  }
  if (route === '/share/room') {
    await service.init();
    if (method === 'GET') {
      const room = service.shareRooms.get(requireId(url.searchParams.get('id')));
      if (!room) throw new ReadingError(ErrorCode.NOT_FOUND, '房间不存在');
      sendJson(res, 200, { ok: true, room, share: service.shareStatus() });
      return;
    }
    const body = await readJsonBody(req, LARGE_BODY);
    const id = requireId(url.searchParams.get('id') || body.id);
    if (method === 'PATCH') {
      sendJson(res, 200, { ok: true, room: await service.shareRoomUpdate(id, body), share: service.shareStatus() });
      return;
    }
    sendJson(res, 200, { ok: true, ...(await service.shareRoomRemove(id)), share: service.shareStatus() });
    return;
  }
  if (route === '/share/room/publish') {
    const body = await readJsonBody(req, LARGE_BODY);
    sendJson(res, 200, { ok: true, room: await service.shareRoomPublish(requireId(body.id), body), share: service.shareStatus() });
    return;
  }
  if (route === '/share/room/offline') {
    const body = await readJsonBody(req, SMALL_BODY);
    sendJson(res, 200, { ok: true, room: await service.shareRoomOffline(requireId(body.id)), share: service.shareStatus() });
    return;
  }
  if (route === '/share/remote/sync') {
    await service.init();
    const result = await service.syncShareToRelay();
    sendJson(res, 200, { ok: true, result, share: service.shareStatus() });
    return;
  }
  if (route === '/share/remote/register') {
    await service.init();
    const body = await readJsonBody(req, SMALL_BODY);
    const result = await service.registerShareRelay(body);
    sendJson(res, 200, { ok: true, result, settings: service._settings(), share: service.shareStatus() });
    return;
  }
  if (route === '/share/discover') {
    await service.init();
    const result = await service.discoverShareRooms();
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/share/discover/room') {
    await service.init();
    const id = String(url.searchParams.get('id') || '').trim();
    const code = String(url.searchParams.get('code') || '');
    const result = await service.discoverShareRoom(id, code);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/share/discover/interactions') {
    await service.init();
    const id = String(url.searchParams.get('id') || '').trim();
    const code = String(url.searchParams.get('code') || '');
    sendJson(res, 200, { ok: true, ...(await service.discoverShareInteractions(id, code)) });
    return;
  }
  if (route === '/share/discover/like') {
    await service.init();
    const body = await readJsonBody(req, SMALL_BODY);
    const result = await service.setDiscoverShareLike(String(body.id || '').trim(), Boolean(body.liked), typeof body.code === 'string' ? body.code : '');
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/share/discover/comment') {
    await service.init();
    const body = await readJsonBody(req, SMALL_BODY);
    const result = await service.addDiscoverShareComment(
      String(body.id || '').trim(),
      body.content,
      typeof body.name === 'string' ? body.name : '',
      typeof body.code === 'string' ? body.code : '',
    );
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/share/discover/comment/delete') {
    await service.init();
    const body = await readJsonBody(req, SMALL_BODY);
    const result = await service.deleteDiscoverShareComment(
      String(body.id || '').trim(),
      String(body.commentId || '').trim(),
      typeof body.code === 'string' ? body.code : '',
    );
    sendJson(res, 200, { ok: true, ...result });
    return;
  }
  if (route === '/share/server') {
    await service.init();
    if (method === 'POST') {
      const share = await service.ensureShareServer();
      sendJson(res, 200, { ok: true, share });
      return;
    }
    sendJson(res, 200, { ok: true, share: service.shareStatus() });
    return;
  }
  throw new ReadingError(ErrorCode.NOT_FOUND, '未知的阅读接口');
}

/**
 * Handle a request whose URL is under /reading/api. Returns true when handled.
 */
export async function handleApiRequest(service, req, res) {
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); } catch { return false; }
  if (!url.pathname.startsWith(`${API_PREFIX}/`) && url.pathname !== API_PREFIX) return false;
  let route = url.pathname.slice(API_PREFIX.length);
  if (!route.startsWith('/')) route = `/${route}`;
  if (url.pathname === API_PREFIX) route = '/bootstrap';
  if (!Object.prototype.hasOwnProperty.call(ROUTE_METHODS, route)) { sendError(res, new ReadingError(ErrorCode.NOT_FOUND, '未知的阅读接口')); return true; }
  try {
    await dispatch(service, route, req, res, url);
  } catch (error) {
    if (!res.headersSent) sendError(res, error);
    else { try { res.end(); } catch { /* ignore */ } }
  }
  return true;
}

/** Node http request listener, useful for tests and non-DSH embedding. */
export function createApiHandler(service) {
  return async (req, res) => {
    const handled = await handleApiRequest(service, req, res);
    if (!handled) { res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'not found' } })); }
  };
}

/** Register every exact route with DSH's webServer service. Returns a disposer. */
export function registerRoutes(webServer, service) {
  const disposers = [];
  for (const route of API_ROUTES) {
    const path = `${API_PREFIX}${route}`;
    try {
      const off = webServer.register({
        kind: 'exact', path,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url || path, 'http://localhost');
            await dispatch(service, route, req, res, url);
          } catch (error) {
            if (!res.headersSent) sendError(res, error);
            else { try { res.end(); } catch { /* ignore */ } }
          }
        },
      });
      if (typeof off === 'function') disposers.push(off);
      else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
    } catch (error) {
      console.error(`[uselessplugin-reading] 注册接口失败 ${path}:`, error?.message || error);
    }
  }
  return () => { for (const off of disposers.splice(0)) { try { off(); } catch { /* ignore */ } } };
}
