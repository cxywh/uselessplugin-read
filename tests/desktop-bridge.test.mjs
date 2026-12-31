import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DesktopBridgeClient } from '../lib/desktop-bridge.js';
import { ErrorCode, ReadingError } from '../lib/errors.js';
import { listenSafe } from './safe-listen.mjs';

// NOTE: `node --test --test-force-exit` used to abort this suite with a libuv
// assertion (src\win\async.c:76). Root cause was Node's built-in undici
// dispatcher (v24.15.0) whose pooled handles get force-killed mid-teardown
// once a suite issues two or more fetch() calls. Destroying the global
// dispatcher at suite end (after hook below) releases those handles cleanly
// and the assertion disappears — no plugin code involved.

const require = createRequire(import.meta.url);
const helper = require('../desktop/reading-bridge.cjs');

test.after(async () => {
  const { getGlobalDispatcher } = await import('undici');
  await getGlobalDispatcher().destroy();
});

function listen(server) {
  return listenSafe(server).then(() => server.address().port);
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

function createHost(overrides = {}) {
  const requests = [];
  // Legado sources often declare loginUrl as a relative path; the bridge must
  // resolve it against bookSourceUrl before opening the embedded browser.
  const state = { cookies: [], sessions: {}, source: { id: 'src-one', sourceName: '测试书源', sourceUrl: 'http://source.test/home', loginUrl: '/login', ...overrides } };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
      requests.push({ method: req.method, path: url.pathname, body, cookie: req.headers.cookie });
      const json = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && url.pathname === '/reading/api/source') {
        json(200, { ok: true, source: state.source });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/reading/api/source/session') {
        state.cookies = body.cookies;
        const session = { cookieCount: body.cookies.length, hasExpires: body.cookies.some((c) => c.expires !== null) };
        state.sessions[body.id] = session;
        json(200, { ok: true, session, source: { ...state.source, browserSession: session } });
        return;
      }
      json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'not found' } });
    });
  });
  return { server, state, requests };
}

function makeWorld(hostUrl, dataDir) {
  const sessions = new Map();
  const views = [];
  const events = [];
  class FakeWebContents extends EventEmitter {
    constructor(partition) {
      super();
      this.partition = partition;
      this.url = '';
      this.status = 200;
      this.loads = [];
      this.scripts = [];
      this.destroyed = false;
      this.beforeLoad = null;
      this.scriptResult = '<html><body><div id="page">fixture</div></body></html>';
    }
    async loadURL(url) {
      this.loads.push(url);
      this.emit('did-start-loading');
      if (this.beforeLoad) await this.beforeLoad(url);
      this.url = url;
      this.emit('did-navigate', {}, url, this.status);
      this.emit('did-stop-loading');
      return { errorCode: 0 };
    }
    async executeJavaScript(code) { this.scripts.push(code); return this.scriptResult; }
    getURL() { return this.url; }
    setUserAgent(value) { this.userAgent = value; }
    setBackgroundColor(value) { this.background = value; }
    isDestroyed() { return this.destroyed; }
    close() { this.destroyed = true; this.emit('destroyed'); }
    stop() {}
    reload() {}
    canGoBack() { return false; }
    canGoForward() { return false; }
  }
  class FakeWebContentsView {
    constructor(options) {
      this.options = options;
      this.webContents = new FakeWebContents(String(options.webPreferences?.partition || ''));
      this.webContents.ownerWindow = null;
      this.bounds = null;
      this.webContents.attached = false;
      views.push(this);
    }
    setBounds(value) { this.bounds = value; }
  }
  function sessionFor(partition) {
    if (sessions.has(partition)) return sessions.get(partition);
    const ses = {
      partition,
      permissionRequestHandler: null,
      permissionCheckHandler: null,
      clearStorageCalls: 0,
      cacheClears: 0,
      cookieList: [],
      listeners: new Map(),
      webRequest: { handler: null, onBeforeRequest(fn) { this.handler = fn; } },
      setPermissionRequestHandler(fn) { this.permissionRequestHandler = fn; },
      setPermissionCheckHandler(fn) { this.permissionCheckHandler = fn; },
      setDevicePermissionHandler(fn) { this.devicePermissionHandler = fn; },
      on(event, fn) {
        if (!this.listeners.has(event)) this.listeners.set(event, []);
        this.listeners.get(event).push(fn);
      },
      cookies: { get: async () => ses.cookieList },
      async clearStorageData() { ses.clearStorageCalls += 1; },
      async clearCache() { ses.cacheClears += 1; },
      async clearAuthCache() {},
    };
    sessions.set(partition, ses);
    return ses;
  }
  const mainWindow = {
    webContents: { send: (...args) => events.push(args), isDestroyed: () => false, __marker: 'main-web-contents' },
    contentView: {
      addChildView(view) { view.webContents.attached = true; view.webContents.ownerWindow = mainWindow; },
      removeChildView(view) { view.webContents.attached = false; view.webContents.ownerWindow = null; },
    },
    isDestroyed: () => false,
    getContentSize: () => [1200, 900],
  };
  const handlers = new Map();
  const listeners = new Map();
  const ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
    removeHandler(channel) { handlers.delete(channel); },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, []);
      listeners.get(channel).push(fn);
    },
    removeListener(channel, fn) { listeners.set(channel, (listeners.get(channel) || []).filter((f) => f !== fn)); },
    async invoke(channel, event, args) {
      const handler = handlers.get(channel);
      assert.equal(typeof handler, 'function', `handler ${channel} exists`);
      return handler(event, args);
    },
    emit(channel, event, args) { for (const fn of listeners.get(channel) || []) fn(event, args); },
    handlerCount() { return handlers.size; },
    listenerCount(channel) { return (listeners.get(channel) || []).length; },
  };
  let beforeQuit = null;
  const app = {
    getVersion: () => '0.4.0-rc.1',
    on(event, fn) { if (event === 'before-quit') beforeQuit = fn; },
    removeListener(event, fn) { if (event === 'before-quit' && beforeQuit === fn) beforeQuit = null; },
    quit() { beforeQuit?.(); },
  };
  const bridge = helper.createReadingBridge({
    app,
    WebContentsView: FakeWebContentsView,
    ipcMain,
    session: { fromPartition: sessionFor },
    getWindow: () => mainWindow,
    getHost: () => ({ url: hostUrl, cookie: 'dsh-session=abc' }),
    dataDir,
  });
  return { sessions, views, events, mainWindow, ipcMain, app, bridge, sessionFor };
}

test('desktop bridge pure validators enforce the security boundaries', () => {
  assert.throws(() => helper.validateTargetUrl('file:///C:/Windows/win.ini', 'http://127.0.0.1:1558'), /只允许打开 http/);
  assert.throws(() => helper.validateTargetUrl('http://user:pass@example.com/', 'http://127.0.0.1:1558'), /凭据/);
  assert.throws(() => helper.validateTargetUrl('http://127.0.0.1:1558/reading', 'http://127.0.0.1:1558/'), /DSH 自身/);
  assert.throws(() => helper.validateTargetUrl('http://169.254.169.254/latest/meta-data', 'http://127.0.0.1:1558'), /不允许/);
  assert.equal(helper.validateTargetUrl('http://127.0.0.1:8765/page', 'http://127.0.0.1:1558').port, '8765');
  assert.equal(helper.isAllowedSubresource('https://cdn.example.com/x.js', 'http://127.0.0.1:1558'), true);
  assert.equal(helper.isAllowedSubresource('http://127.0.0.1:1558/api', 'http://127.0.0.1:1558'), false);
  assert.equal(helper.isAllowedSubresource('file:///etc/passwd', 'http://127.0.0.1:1558'), false);
  assert.match(helper.partitionFor('source-a'), /^persist:reading-source-[0-9a-f]{24}$/);
  assert.equal(helper.partitionFor('source-a'), helper.partitionFor('source-a'));
  assert.notEqual(helper.partitionFor('source-a'), helper.partitionFor('source-b'));
  const headers = helper.sanitizeHeaders({ Cookie: 'a=b', Host: 'evil', 'User-Agent': ' UA\nX ', 'X-Test': 'ok' });
  assert.deepEqual(headers, { 'User-Agent': 'UA X', 'X-Test': 'ok' });
  const cookies = helper.normalizeElectronCookies([
    { name: 'sid', value: 'v', domain: '.example.com', path: '/', expirationDate: Date.now() / 1000 + 3600, secure: true, httpOnly: true },
    { name: 'old', value: 'v', domain: 'example.com', expirationDate: 1 },
  ]);
  assert.equal(cookies.length, 1);
  assert.equal(cookies[0].hostOnly, false);
  assert.ok(cookies[0].expires > Date.now());
  assert.deepEqual(helper.sanitizeBounds({ x: -5, y: 2.4, width: 300.6, height: 10 }), { x: 0, y: 2, width: 301, height: 10 });
  const huge = 'x'.repeat(helper.MAX_RESPONSE_CHARS + 100);
  assert.match(helper.snapshotGuard(huge), /snapshot truncated/);
  assert.equal(helper.snapshotGuard('small'), 'small');
});

test('desktop bridge serves RPC, isolated persistent partitions and graceful cleanup', async () => {
  const host = createHost();
  const hostPort = await listen(host.server);
  const hostUrl = `http://127.0.0.1:${hostPort}/`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlg-bridge-'));
  const world = makeWorld(hostUrl, dataDir);
  const bridge = world.bridge;
  try {
    await bridge.ready;
    const client = new DesktopBridgeClient({ dataDir });
    const status = client.status();
    assert.equal(status.available, true);
    assert.equal(status.version, '0.4.0-rc.1');
    const discovery = JSON.parse(fs.readFileSync(path.join(dataDir, 'desktop-bridge.json'), 'utf8'));
    assert.equal(discovery.protocolVersion, 1);
    assert.equal(discovery.token.length, 64);
    assert.equal(discovery.pid, process.pid);
    assert.equal(client.status().message, '');

    const sourceId = 'src-one';
    const partition = helper.partitionFor(sourceId);
    const fetched = await client.browserFetch({
      url: 'http://source.test/search?q=dune',
      method: 'GET',
      headers: { 'User-Agent': 'ReadingTest/1.0', Cookie: 'must-not-pass' },
      webJs: 'document.title',
      webViewDelayTime: 5,
      timeoutMs: 5_000,
    }, { id: sourceId }, { stage: 'search' });
    const view = world.views.at(-1);
    assert.equal(view.options.webPreferences.partition, partition);
    assert.equal(view.options.webPreferences.sandbox, true);
    assert.equal(view.options.webPreferences.contextIsolation, true);
    assert.equal(view.options.webPreferences.nodeIntegration, false);
    // Automated WebView rules use a detached throw-away view and must never
    // cover the DSH window or a visible login session.
    assert.equal(view.webContents.attached, false);
    assert.equal(view.webContents.ownerWindow, null);
    assert.equal(world.bridge.getState().active, null);
    assert.equal(view.webContents.userAgent, 'ReadingTest/1.0');
    assert.equal(view.webContents.loads[0], 'http://source.test/search?q=dune');
    assert.deepEqual(view.webContents.scripts, ['document.title']);
    assert.match(fetched.body, /<div id="page">fixture<\/div>/);
    assert.equal(fetched.url, 'http://source.test/search?q=dune');
    const ses = world.sessions.get(partition);
    assert.equal(ses.permissionRequestHandler({}, 'camera', () => {}), undefined);
    assert.equal(ses.permissionCheckHandler(), false);
    assert.equal(ses.webRequest.handler({ url: 'https://cdn.source.test/a.js' }, () => {}) === undefined, true);
    let subDecision = null;
    ses.webRequest.handler({ url: new URL('/reading', hostUrl).href }, (decision) => { subDecision = decision; });
    assert.deepEqual(subDecision, { cancel: true });
    assert.equal(host.requests.at(-1).cookie, 'dsh-session=abc');
    assert.equal(host.requests.at(-1).path, '/reading/api/source');
    assert.equal(host.requests.every((r) => !('cookie' in r) || r.path !== '/reading/api/source/session'), true);

    const trusted = { sender: world.mainWindow.webContents, senderFrame: { url: 'dsh-app://app/index.html' } };
    const denied = await world.ipcMain.invoke(helper.IPC.open, { sender: {}, senderFrame: { url: 'dsh-app://app/' } }, { sourceId, target: 'login' });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'FORBIDDEN');
    const opened = await world.ipcMain.invoke(helper.IPC.open, trusted, { sourceId, target: 'login' });
    assert.equal(opened.ok, true);
    assert.equal(world.views.at(-1).webContents.url, 'http://source.test/login');

    world.ipcMain.emit(helper.IPC.setBounds, trusted, { x: 10, y: 20, width: 5000, height: 700 });
    assert.deepEqual(world.views.at(-1).bounds, { x: 10, y: 20, width: 1190, height: 700 });
    const stateReply = await world.ipcMain.invoke(helper.IPC.getState, trusted, {});
    assert.equal(stateReply.ok, true);
    assert.equal(stateReply.state.ready, true);
    assert.equal(stateReply.state.active.sourceId, sourceId);
    assert.equal(stateReply.state.active.loading, false);

    // A background WebView fetch while the visible browser is open must not
    // navigate, resize, or re-attach that visible view.
    const visibleView = world.views.at(-1);
    const visibleUrl = visibleView.webContents.url;
    const countBeforeFetch = world.views.length;
    const background = await client.browserFetch({ url: 'http://source.test/chapter/7' }, { id: sourceId }, { stage: 'content' });
    assert.match(background.body, /fixture/);
    assert.equal(world.views.length, countBeforeFetch + 1);
    const backgroundView = world.views.at(-1);
    assert.equal(backgroundView.webContents.attached, false);
    assert.equal(backgroundView.webContents.ownerWindow, null);
    assert.equal(backgroundView.webContents.destroyed, true);
    assert.equal(backgroundView.options.webPreferences.partition, partition);
    assert.equal(backgroundView.webContents.loads[0], 'http://source.test/chapter/7');
    assert.equal(visibleView.webContents.attached, true);
    assert.equal(visibleView.webContents.url, visibleUrl);
    assert.equal(world.bridge.getState().active.url, visibleUrl);
    assert.equal(world.bridge.getState().active.sourceId, sourceId);

    await assert.rejects(
      client.browserFetch({ url: 'http://source.test/api', method: 'POST' }, { id: sourceId }),
      (error) => error instanceof ReadingError && error.code === ErrorCode.BROWSER_UNSUPPORTED,
    );
    // A background fetch for another source never disturbs the visible view.
    // Opening that source in the visible browser closes the previous one and
    // creates a fresh view in the other source's persistent partition.
    host.state.source = { ...host.state.source, id: 'src-two', sourceName: '第二个源' };
    await client.browserFetch({ url: 'http://source.test/two' }, { id: 'src-two' });
    assert.equal(visibleView.webContents.attached, true);
    assert.equal(visibleView.webContents.url, visibleUrl);
    assert.equal(world.views.at(-1).options.webPreferences.partition, helper.partitionFor('src-two'));

    const cookies = [
      { name: 'sid', value: 'secret', domain: '.source.test', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
      { name: 'expired', value: 'x', domain: '.source.test', expirationDate: 1 },
    ];
    world.sessions.get(helper.partitionFor('src-two')).cookieList = cookies;
    await world.ipcMain.invoke(helper.IPC.open, trusted, { sourceId: 'src-two', target: 'login' });
    const imported = await world.ipcMain.invoke(helper.IPC.importSession, trusted, { sourceId: 'src-two' });
    assert.equal(imported.ok, true);
    assert.equal(imported.cookieCount, 1);
    assert.equal(imported.session.cookieCount, 1);
    assert.deepEqual(host.state.cookies.map((c) => c.name), ['sid']);
    assert.equal(host.state.cookies[0].domain, 'source.test');
    assert.equal(host.requests.some((r) => r.path === '/reading/api/source/session' && r.method === 'POST'), true);
    assert.equal(world.events.some(([channel, payload]) => channel === helper.IPC.event && payload.type === 'session-imported'), true);

    const exportAttempt = await fetch(`http://127.0.0.1:${discovery.port}/session/export`, {
      method: 'POST',
      headers: { authorization: `Bearer ${discovery.token}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(exportAttempt.status, 403);
    const unauthorized = await fetch(`http://127.0.0.1:${discovery.port}/status`);
    assert.equal(unauthorized.status, 401);
    const hostSecretTry = await fetch(`http://127.0.0.1:${discovery.port}/fetch`, {
      method: 'POST',
      headers: { authorization: `Bearer ${discovery.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId, url: hostUrl, method: 'GET' }),
    });
    const secretBody = await hostSecretTry.json();
    assert.equal(secretBody.ok, false);
    assert.equal(secretBody.error.code, 'BLOCKED_ADDRESS');

    await client.clearPartition('src-two');
    assert.equal(world.sessions.get(helper.partitionFor('src-two')).clearStorageCalls, 1);
    const closed = await client.closeActive();
    assert.equal(closed, undefined);
    assert.equal(bridge.getState().active, null);
    // dispose leaves no discovery file or IPC handlers behind.
    world.app.quit();
    assert.equal(fs.existsSync(path.join(dataDir, 'desktop-bridge.json')), false);
    assert.equal(world.ipcMain.handlerCount(), 0);
    assert.equal(world.ipcMain.listenerCount(helper.IPC.setBounds), 0);
  } finally {
    bridge.dispose();
    await closeServer(host.server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('desktop bridge client reports unavailable/missing bridge and maps status errors', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlg-bridge-empty-'));
  try {
    const client = new DesktopBridgeClient({ dataDir });
    assert.equal(client.status().available, false);
    await assert.rejects(client.browserFetch({ url: 'http://source.test/' }, { id: 'x' }),
      (error) => error instanceof ReadingError && error.code === ErrorCode.BROWSER_UNAVAILABLE);
    fs.writeFileSync(path.join(dataDir, 'desktop-bridge.json'), JSON.stringify({
      protocolVersion: 1, port: 65534, token: 'x'.repeat(64), pid: 999_999_999, platform: 'win32', version: '0.4.0-rc.1',
    }));
    assert.equal(client.status().available, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
