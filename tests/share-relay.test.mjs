// Tests for pushing published share snapshots to a user's VPS relay.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { listenSafe } from './safe-listen.mjs';

const require = createRequire(import.meta.url);

function findPluginRoot() {
  let dir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  for (let i = 0; i < 10; i += 1) {
    if (dir.endsWith('uselessplugin-reading')) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('plugin root not found');
}

const pluginRoot = findPluginRoot();

async function loadLib(modulePath) {
  const mod = await import(`${require('url').pathToFileURL(path.join(pluginRoot, modulePath)).href}?t=${Date.now()}-${Math.random()}`);
  return mod;
}

async function tmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'rlg-relay-'));
}

async function waitFor(condition, timeoutMs = 4000) {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test.after(async () => {
  const { getGlobalDispatcher } = await import('undici');
  await getGlobalDispatcher().destroy();
});

async function startMockRelay({ token = 'secret-token', reject = false, conflict = false } = {}) {
  const received = [];
  let rejectMode = reject;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const isHealth = req.method === 'GET' && req.url === '/api/health';
      const ok = !rejectMode && (isHealth || req.headers.authorization === `Bearer ${token}`);
      received.push({ method: req.method, url: req.url, authorization: req.headers.authorization || '', raw });
      if (!ok) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'reading-relay' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/rooms/sync') {
        if (conflict) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'room id conflict' }));
          return;
        }
        const body = JSON.parse(raw || '{}');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, count: (body.rooms || []).length }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
  });
  await listenSafe(server);
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    setReject: (value) => { rejectMode = Boolean(value); },
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    }),
  };
}

test('relay client: sends bearer token, full snapshot body, and health check', async () => {
  const { ShareRelayClient } = await loadLib('lib/share/relay.js');
  const relay = await startMockRelay({ token: 'abc123' });
  try {
    const client = new ShareRelayClient();
    const rooms = [{ id: 'r1', title: 'Hello', html: '<p>hi</p>', status: 'published' }];
    const result = await client.sync({ enabled: true, baseUrl: relay.baseUrl + '/', token: 'abc123' }, rooms);
    assert.equal(result.count, 1);
    const syncReq = relay.received.find((r) => r.url === '/api/rooms/sync');
    assert.ok(syncReq);
    assert.equal(syncReq.authorization, 'Bearer abc123');
    assert.deepEqual(JSON.parse(syncReq.raw).rooms, rooms);

    const health = await client.health({ enabled: true, baseUrl: relay.baseUrl, token: 'abc123' });
    assert.equal(health.service, 'reading-relay');
    const healthReq = relay.received.find((r) => r.url === '/api/health');
    assert.equal(healthReq.authorization, '');

    await assert.rejects(
      () => client.sync({ enabled: true, baseUrl: relay.baseUrl, token: 'wrong' }, rooms),
      (e) => /401/.test(String(e.message)),
    );
  } finally {
    await relay.close();
  }
});

test('service relay: validates config, syncs published/offline snapshots, hides token, persists', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const relay = await startMockRelay({ token: 'vps-token' });
  const dir = await tmpDir();
  let service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    // Enabling without a token is rejected.
    await assert.rejects(
      () => service.updateSettings({ share: { remote: { enabled: true } } }),
      (e) => e.code === 'BAD_REQUEST',
    );
    await assert.rejects(
      () => service.updateSettings({ share: { remote: { enabled: true, baseUrl: relay.baseUrl, token: '' } } }),
      (e) => e.code === 'BAD_REQUEST',
    );
    await assert.rejects(
      () => service.updateSettings({ share: { remote: { enabled: true, baseUrl: 'ftp://x', token: 't' } } }),
      (e) => e.code === 'BAD_REQUEST',
    );

    // Configuring a valid relay performs an initial (empty) sync.
    const saved = await service.updateSettings({ share: { remote: { enabled: true, baseUrl: relay.baseUrl + '/', token: 'vps-token' } } });
    assert.ok(saved);
    assert.equal(relay.received.filter((r) => r.url === '/api/rooms/sync').length, 1);
    assert.deepEqual(JSON.parse(relay.received.filter((r) => r.url === '/api/rooms/sync')[0].raw).rooms, []);

    // Drafts are never pushed.
    const doc = await service.shareDocCreate({ text: '# 草稿\n\n尚未发布的内容' });
    const draft = await service.shareRoomCreate({ docId: doc.id });
    assert.equal(draft.status, 'draft');
    assert.equal(relay.received.filter((r) => r.url === '/api/rooms/sync').length, 1);

    // Publishing pushes sanitized snapshot; access code is stored as hash only.
    const pub = await service.shareRoomCreate({ title: '公开文章', body: '<p>正文内容</p><script>evil()</script>', access: { mode: 'public' } });
    const publishedRoom = await service.shareRoomPublish(pub.id, { access: { mode: 'code', code: 'open-sesame', hint: '提示' } });
    const lastSync = () => JSON.parse(relay.received.filter((r) => r.url === '/api/rooms/sync').at(-1).raw);
    const syncedRooms = lastSync().rooms;
    const pushed = syncedRooms.find((r) => r.id === publishedRoom.id);
    assert.ok(pushed);
    assert.equal(pushed.status, 'published');
    assert.equal(pushed.accessMode, 'code');
    assert.equal(pushed.codeHash.length, 64);
    assert.equal(pushed.codeHint, '提示');
    assert.ok(!relay.received.at(-1).raw.includes('open-sesame'), 'plaintext access code is never sent');
    assert.ok(!pushed.html.includes('script'), 'html is sanitized');
    assert.equal(syncedRooms.length, 1, 'draft room not included');

    // Offline keeps the snapshot but marks it offline; deletion removes it.
    await service.shareRoomOffline(publishedRoom.id);
    const offlinePushed = lastSync().rooms.find((r) => r.id === publishedRoom.id);
    assert.equal(offlinePushed.status, 'offline');
    await service.shareRoomRemove(publishedRoom.id);
    assert.deepEqual(lastSync().rooms, []);

    // Status exposes relay state without leaking the token.
    const status = service.shareStatus();
    assert.equal(status.remote.enabled, true);
    assert.equal(status.remote.baseUrl, relay.baseUrl);
    assert.equal(status.remote.configured, true);
    assert.ok(status.remote.lastSyncAt);
    assert.ok(!JSON.stringify(status).includes('vps-token'));

    // Settings survive a restart.
    const persistedSyncAt = status.remote.lastSyncAt;
    const rawSettings = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.equal(rawSettings.share.relayStatus.lastSyncAt, persistedSyncAt, 'relay sync state is persisted in settings.json');
    await service.close();

    // Restart while the relay is unreachable: the last successful sync time
    // must still be restored (instead of flipping back to "待同步"), and the
    // failed background check is recorded.
    relay.setReject(true);
    service = new ReadingService({ dataDir: dir, desktopBridge: false });
    await service.init();
    await waitFor(() => service.shareStatus().remote.lastError !== '');
    const failedRestart = service.shareStatus();
    assert.equal(failedRestart.remote.enabled, true);
    assert.equal(failedRestart.remote.baseUrl, relay.baseUrl);
    assert.equal(failedRestart.remote.configured, true);
    assert.equal(failedRestart.remote.lastSyncAt, persistedSyncAt);
    assert.match(failedRestart.remote.lastError, /401/);

    // Restart with the relay reachable again: startup re-syncs in the
    // background, clears the error and confirms the snapshots on the relay.
    await service.close();
    relay.setReject(false);
    const syncCountBeforeResync = relay.received.filter((r) => r.url === '/api/rooms/sync').length;
    service = new ReadingService({ dataDir: dir, desktopBridge: false });
    await service.init();
    await waitFor(() => relay.received.filter((r) => r.url === '/api/rooms/sync').length > syncCountBeforeResync);
    await waitFor(() => service.shareStatus().remote.lastError === '');
    const syncedRestart = service.shareStatus();
    assert.equal(syncedRestart.remote.enabled, true);
    assert.equal(syncedRestart.remote.configured, true);
    assert.ok(syncedRestart.remote.lastSyncAt);
    assert.ok(syncedRestart.remote.lastSyncAt >= persistedSyncAt);
  } finally {
    await service.close();
    await relay.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('service relay: sync failure is recorded without breaking local publish', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const relay = await startMockRelay({ token: 'right-token', reject: true });
  const dir = await tmpDir();
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    await service.updateSettings({ share: { remote: { enabled: true, baseUrl: relay.baseUrl, token: 'wrong-token' } } });
    const room = await service.shareRoomCreate({ title: '本地仍可发布', body: '<p>正文</p>', access: { mode: 'public' } });
    const published = await service.shareRoomPublish(room.id);
    assert.equal(published.status, 'published');
    const status = service.shareStatus();
    assert.match(status.remote.lastError, /401/);
    const rawSettings = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf8'));
    assert.match(rawSettings.share.relayStatus.lastError, /401/);
    await assert.rejects(() => service.syncShareToRelay(), (e) => e.code === 'NETWORK');
    assert.equal(service.shareRooms.getPublished(room.id).title, '本地仍可发布');
  } finally {
    await service.close();
    await relay.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('service relay: room id conflict is explained as an ownership problem', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const relay = await startMockRelay({ token: 'right-token', conflict: true });
  const dir = await tmpDir();
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    await service.updateSettings({ share: { remote: { enabled: true, baseUrl: relay.baseUrl, token: 'right-token' } } });
    const room = await service.shareRoomCreate({ title: '冲突房间', body: '<p>正文</p>', access: { mode: 'public' } });
    const published = await service.shareRoomPublish(room.id);
    assert.equal(published.status, 'published');
    assert.match(service.shareStatus().remote.lastError, /另一个账号/);
    await assert.rejects(
      () => service.syncShareToRelay(),
      (e) => e.code === 'NETWORK' && /原发布账号|转移该房间的所有权/.test(e.message),
    );
    assert.equal(service.shareRooms.getPublished(room.id).title, '冲突房间');
  } finally {
    await service.close();
    await relay.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('relay client: retries transient fetch failures, reuses clientKey, and formats network causes', async () => {
  const { ShareRelayClient, formatRelayNetworkError } = await loadLib('lib/share/relay.js');
  const bodies = [];
  let calls = 0;
  const client = new ShareRelayClient({
    retryDelaysMs: [1, 1],
    fetchImpl: async (url, init) => {
      calls += 1;
      bodies.push(init.body);
      const error = new TypeError('fetch failed');
      error.cause = { code: 'ECONNRESET' };
      throw error;
    },
  });
  await assert.rejects(
    () => client.addComment({ baseUrl: 'http://127.0.0.1:1', token: 'rd_x' }, 'abc', { content: '你好', name: '我' }),
    (e) => e.message === 'fetch failed' && e.relayCauseCode === 'ECONNRESET',
  );
  assert.equal(calls, 3, 'one initial attempt plus two retries');
  assert.equal(new Set(bodies).size, 1, 'the same body/clientKey is reused across retries');
  assert.match(JSON.parse(bodies[0]).clientKey, /^[A-Za-z0-9_-]{8,64}$/);
  assert.match(
    formatRelayNetworkError({ name: 'TypeError', message: 'fetch failed', cause: { code: 'ECONNRESET' } }),
    /与分享中继的连接被中断，请稍后重试（ECONNRESET）/,
  );
  assert.match(
    formatRelayNetworkError({ name: 'TypeError', message: 'fetch failed', cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
    /连接分享中继超时，请检查网络后重试（UND_ERR_CONNECT_TIMEOUT）/,
  );

  // HTTP error responses are not retried.
  let httpCalls = 0;
  const httpClient = new ShareRelayClient({
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      httpCalls += 1;
      return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json' } });
    },
  });
  await assert.rejects(
    () => httpClient.addComment({ baseUrl: 'http://127.0.0.1:1', token: 'rd_x' }, 'abc', { content: 'hi' }),
    (e) => e.code === 'rate_limited',
  );
  assert.equal(httpCalls, 1);

  // A transient failure succeeds on a later attempt.
  let attempts = 0;
  const flaky = new ShareRelayClient({
    retryDelaysMs: [1, 1],
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 3) {
        const error = new TypeError('fetch failed');
        error.cause = { code: 'UND_ERR_SOCKET' };
        throw error;
      }
      return new Response(JSON.stringify({
        ok: true,
        comment: { id: 'aaaaaaaaaaaa', name: 'me', content: 'hi', createdAt: '', mine: true, canDelete: true },
        commentCount: 1,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const ok = await flaky.addComment({ baseUrl: 'http://127.0.0.1:1', token: 'rd_x' }, 'abc', { content: 'hi' });
  assert.equal(ok.commentCount, 1);
  assert.equal(attempts, 3);
});

test('service interactions: connection failure shows a readable cause instead of bare "fetch failed"', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const dir = await tmpDir();
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    await service.init();
    await service.updateSettings({ share: { remote: { baseUrl: 'https://relay.example.com' } } });
    service._ensureShareReaderToken = async () => 'rd_test';
    service.shareRelay = {
      addComment: async () => {
        const error = new TypeError('fetch failed');
        error.cause = { code: 'ECONNRESET' };
        throw error;
      },
    };
    await assert.rejects(
      () => service.addDiscoverShareComment('a9e5c91c5ee1', '测试评论', '读者'),
      (e) => e.code === 'NETWORK' && e.message === '发表评论失败：与分享中继的连接被中断，请稍后重试（ECONNRESET）',
    );
  } finally {
    await service.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('default public relay is preconfigured and can be overridden', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const { PUBLIC_RELAY_URL } = await loadLib('lib/share/relay.js');
  const dir = await tmpDir();
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    await service.init();
    assert.equal(PUBLIC_RELAY_URL, 'https://share.cxywh.cn');
    assert.equal(service._settings().share.remote.baseUrl, PUBLIC_RELAY_URL);
    assert.equal(service.shareStatus().remote.baseUrl, PUBLIC_RELAY_URL);
    assert.equal(service.shareStatus().remote.enabled, false);
    assert.equal(service.shareStatus().remote.configured, false);
    assert.equal(service._shareDiscoverBaseUrl(), PUBLIC_RELAY_URL);

    await service.updateSettings({ share: { remote: { baseUrl: 'https://relay.example.com' } } });
    assert.equal(service._settings().share.remote.baseUrl, 'https://relay.example.com');
    assert.equal(service.shareStatus().remote.baseUrl, 'https://relay.example.com');
  } finally {
    await service.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
