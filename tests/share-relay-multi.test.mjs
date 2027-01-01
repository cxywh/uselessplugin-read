// End-to-end tests for the multi-tenant relay: spawns the real Python relay
// (desktop/relay/reading-relay.py) and drives it through ReadingService.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { listenSafe, freeSafePort } from './safe-listen.mjs';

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
  return import(`${require('url').pathToFileURL(path.join(pluginRoot, modulePath)).href}?t=${Date.now()}-${Math.random()}`);
}

function findPython() {
  for (const candidate of ['python', 'python3', 'py']) {
    try {
      const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 8000 });
      if (r.status === 0) return candidate;
    } catch { /* try next */ }
  }
  return null;
}

async function freePort() {
  return freeSafePort();
}

async function waitHealthy(baseUrl, child, logs) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`relay exited early: ${logs.join('')}`);
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return await res.json();
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`relay did not become healthy: ${logs.join('')}`);
}

async function startRelay({
  allowRegistration = true, inviteCode = '', maxRoomsPerAccount = 3, maxRooms = 8,
  ownerToken = 'owner-token-0123456789abcdef', maxTotalBytes = undefined, seedLegacy = null,
} = {}) {
  const python = findPython();
  if (!python) return { skip: true };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-relay-py-'));
  const port = await freePort();
  const configPath = path.join(dir, 'config.json');
  const dataFile = path.join(dir, 'rooms.json');
  const dbFile = path.join(dir, 'rooms.sqlite3');
  if (seedLegacy !== null) await fs.writeFile(dataFile, JSON.stringify(seedLegacy));
  const config = {
    listen: '127.0.0.1', port, token: ownerToken, dataFile,
    allowRegistration, inviteCode, maxAccounts: 10, maxRoomsPerAccount, maxRooms,
  };
  if (maxTotalBytes !== undefined) config.maxTotalBytes = maxTotalBytes;
  await fs.writeFile(configPath, JSON.stringify(config));
  const logs = [];
  const child = spawn(python, [path.join(pluginRoot, 'desktop', 'relay', 'reading-relay.py'), configPath], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  const baseUrl = `http://127.0.0.1:${port}`;
  const health = await waitHealthy(baseUrl, child, logs);
  return {
    baseUrl, dataFile, dbFile, dir, ownerToken, health,
    close: async () => {
      child.kill();
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', resolve);
        setTimeout(resolve, 1500);
      });
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

// Reads rows from the SQLite database through Python's stdlib, matching how
// the relay itself is deployed.
function relayQuery(dbFile, sql, params = []) {
  const python = findPython();
  if (!python) throw new Error('python not available');
  const script = [
    'import json, sqlite3, sys',
    'conn = sqlite3.connect(sys.argv[1])',
    'conn.row_factory = sqlite3.Row',
    'rows = [dict(r) for r in conn.execute(sys.argv[2], json.loads(sys.argv[3])).fetchall()]',
    'conn.close()',
    'print(json.dumps(rows, ensure_ascii=False))',
  ].join('\n');
  const result = spawnSync(python, ['-c', script, dbFile, sql, JSON.stringify(params)], { encoding: 'utf8', timeout: 15000 });
  if (result.status !== 0) throw new Error(`sqlite query failed: ${result.stderr}`);
  return JSON.parse(result.stdout || '[]');
}

async function readDbBytes(dbFile) {
  const parts = [];
  for (const name of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
    try { parts.push(await fs.readFile(name)); } catch { /* optional sidecar */ }
  }
  return Buffer.concat(parts).toString('latin1');
}

function jsonRequest(baseUrl, route, { method = 'GET', token = '', body = null, plugin = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (plugin) headers['X-Reading-Plugin'] = '1';
  return fetch(`${baseUrl}${route}`, { method, headers, body: body === null ? undefined : JSON.stringify(body) });
}

async function enrollReader(baseUrl) {
  const res = await jsonRequest(baseUrl, '/api/reader/register', { method: 'POST', plugin: true, body: {} });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.match(payload.token, /^rd_/);
  return payload.token;
}

function readRoomRequest(baseUrl, id, token, code = '') {
  const headers = { Accept: 'application/json', 'X-Reading-Plugin': '1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const query = code ? `?code=${encodeURIComponent(code)}` : '';
  return fetch(`${baseUrl}/api/room/${encodeURIComponent(id)}${query}`, { headers });
}

const room = (id, overrides = {}) => ({
  id, title: `T-${id}`, summary: '', html: `<p>body-${id}</p>`, status: 'published',
  accessMode: 'public', ...overrides,
});

test('multi-tenant relay: registration, isolated tenants, access codes, quotas, account deletion', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 3, maxRooms: 6 });
  if (relay.skip) return t.skip('python not available');
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-mt-a-'));
  const dirB = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-mt-b-'));
  const { ReadingService } = await loadLib('lib/service.js');
  const serviceA = new ReadingService({ dataDir: dirA, desktopBridge: false });
  const serviceB = new ReadingService({ dataDir: dirB, desktopBridge: false });
  try {
    // --- owner (legacy single token) still syncs as before ---
    const ownerSync = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: relay.ownerToken, body: { rooms: [room('ownerroom1')] } });
    assert.equal(ownerSync.status, 200);
    // Browser pages never expose rooms anymore; plugin-only static notice.
    const ownerPage = await fetch(`${relay.baseUrl}/room/ownerroom1`);
    assert.equal(ownerPage.status, 403);
    assert.ok(!(await ownerPage.text()).includes('T-ownerroom1'));
    const home = await fetch(`${relay.baseUrl}/`);
    assert.equal(home.status, 403);
    assert.ok(!(await home.text()).includes('T-ownerroom1'));
    assert.equal(relay.health.registrationOpen, true);
    assert.equal(relay.health.pluginOnly, true);
    assert.equal(relay.health.rooms, undefined);
    // Raw API without plugin header/token is rejected.
    assert.equal((await fetch(`${relay.baseUrl}/api/rooms`)).status, 403);
    assert.equal((await jsonRequest(relay.baseUrl, '/api/rooms', { plugin: true })).status, 401);
    assert.equal((await readRoomRequest(relay.baseUrl, 'ownerroom1', '')).status, 401);
    assert.equal((await readRoomRequest(relay.baseUrl, 'ownerroom1', 'not-a-token')).status, 401);
    const noHeaderRegister = await jsonRequest(relay.baseUrl, '/api/reader/register', { method: 'POST', body: {} });
    assert.equal(noHeaderRegister.status, 403);
    assert.equal((await noHeaderRegister.json()).error, 'plugin_required');
    const reader = await enrollReader(relay.baseUrl);
    const ownerList = await jsonRequest(relay.baseUrl, '/api/rooms', { token: reader, plugin: true });
    assert.equal(ownerList.status, 200);
    assert.ok((await ownerList.json()).rooms.some((r) => r.id === 'ownerroom1'));
    const ownerRead = await readRoomRequest(relay.baseUrl, 'ownerroom1', reader);
    assert.equal(ownerRead.status, 200);
    assert.ok((await ownerRead.json()).room.html.includes('body-ownerroom1'));

    // --- tenant A enrolls and publishes two rooms (one public, one code-protected) ---
    const regA = await serviceA.registerShareRelay({ baseUrl: relay.baseUrl });
    assert.match(regA.accountId, /^[0-9a-f]{8}$/);
    assert.equal(regA.maxRooms, 3);
    assert.equal(serviceA.shareStatus().remote.configured, true);
    assert.equal(serviceA.shareStatus().remote.enabled, true);
    const regB = await serviceB.registerShareRelay({ baseUrl: relay.baseUrl });
    assert.match(regB.accountId, /^[0-9a-f]{8}$/);
    assert.notEqual(regA.accountId, regB.accountId);
    const tokenA = serviceA.store.getSettings().share.remote.token;
    const tokenB = serviceB.store.getSettings().share.remote.token;
    assert.match(tokenA, /^rr_/);
    assert.match(tokenB, /^rr_/);
    assert.notEqual(tokenA, tokenB);

    const roomA = await serviceA.shareRoomCreate({ title: '甲的文章', body: '<p>alpha-content</p><script>evil()</script>', access: { mode: 'public' } });
    const pubA = await serviceA.shareRoomPublish(roomA.id);
    assert.equal(serviceA.shareStatus().remote.lastError, '');
    const pageA = await readRoomRequest(relay.baseUrl, pubA.id, reader);
    assert.equal(pageA.status, 200);
    const bodyA = await pageA.json();
    assert.equal(bodyA.room.title, '甲的文章');
    assert.ok(bodyA.room.html.includes('alpha-content'));
    assert.ok(!bodyA.room.html.includes('<script>'));
    assert.equal((await fetch(`${relay.baseUrl}/room/${pubA.id}`)).status, 403);

    const codeRoom = await serviceA.shareRoomCreate({ title: '口令文章', body: '<p>secret-body</p>', access: { mode: 'public' } });
    await serviceA.shareRoomPublish(codeRoom.id, { access: { mode: 'code', code: 'secret-code-xyz', hint: '暗号' } });
    const lockedReq = await readRoomRequest(relay.baseUrl, codeRoom.id, reader);
    assert.equal(lockedReq.status, 401);
    const lockedPayload = await lockedReq.json();
    assert.equal(lockedPayload.error, 'code_required');
    assert.equal(lockedPayload.codeHint, '暗号');
    assert.equal('html' in lockedPayload, false);
    const wrongReq = await readRoomRequest(relay.baseUrl, codeRoom.id, reader, 'wrong');
    assert.equal(wrongReq.status, 403);
    assert.equal((await wrongReq.json()).error, 'code_incorrect');
    assert.equal((await fetch(`${relay.baseUrl}/room/${codeRoom.id}?code=secret-code-xyz`)).status, 403);
    const goodCode = await readRoomRequest(relay.baseUrl, codeRoom.id, reader, 'secret-code-xyz');
    assert.equal(goodCode.status, 200);
    assert.ok((await goodCode.json()).room.html.includes('secret-body'));

    // --- tenant B's sync never wipes A's or the owner's rooms ---
    const roomB = await serviceB.shareRoomCreate({ title: '乙的文章', body: '<p>beta-content</p>', access: { mode: 'public' } });
    const pubB = await serviceB.shareRoomPublish(roomB.id);
    assert.equal(serviceB.shareStatus().remote.lastError, '');
    const indexJson = await (await jsonRequest(relay.baseUrl, '/api/rooms', { token: reader, plugin: true })).json();
    const titles = indexJson.rooms.map((r) => r.title);
    assert.ok(titles.includes('甲的文章') && titles.includes('乙的文章') && titles.includes('T-ownerroom1'));
    assert.ok(indexJson.rooms.every((r) => !('html' in r) && !('codeHash' in r)));
    assert.equal((await readRoomRequest(relay.baseUrl, pubA.id, reader)).status, 200);

    // B cannot claim a room id already owned by A.
    const conflict = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: tokenB, body: { rooms: [room(pubA.id)] } });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, 'room id conflict');
    assert.equal((await readRoomRequest(relay.baseUrl, pubA.id, reader)).status, 200);

    // Account endpoint reports identity and quota.
    const acct = await (await jsonRequest(relay.baseUrl, '/api/account', { token: tokenB })).json();
    assert.equal(acct.accountId, regB.accountId);
    assert.equal(acct.maxRooms, 3);
    assert.equal(acct.roomCount, 1);

    // Per-account quota enforced server-side.
    const tooMany = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: tokenB, body: { rooms: [room('q1'), room('q2'), room('q3'), room('q4')] } });
    assert.equal(tooMany.status, 400);
    assert.equal((await tooMany.json()).error, 'too many rooms');

    // Plaintext access code and raw tokens never reach the SQLite database.
    const stored = await readDbBytes(relay.dbFile);
    assert.ok(!stored.includes('secret-code-xyz'), 'plaintext access code must not be stored');
    assert.ok(!stored.includes(tokenA), 'tenant A token must be stored hashed');
    assert.ok(!stored.includes(tokenB), 'tenant B token must be stored hashed');
    assert.ok(!stored.includes(relay.ownerToken), 'owner token must not be stored');
    assert.ok(!stored.includes(reader), 'reader token must be stored hashed');
    await assert.rejects(fs.access(relay.dataFile), 'new deployments must not write a monolithic JSON file');
    const accounts = relayQuery(relay.dbFile, 'SELECT tokenHash FROM accounts');
    assert.equal(accounts.length, 2);
    assert.ok(accounts.every((a) => /^[0-9a-f]{64}$/.test(a.tokenHash)));
    const readers = relayQuery(relay.dbFile, 'SELECT tokenHash FROM readers');
    assert.equal(readers.length, 1);
    assert.ok(readers.every((r) => /^[0-9a-f]{64}$/.test(r.tokenHash)));

    // A goes offline/removes one room; B's room stays published.
    await serviceA.shareRoomOffline(pubA.id);
    assert.equal((await readRoomRequest(relay.baseUrl, pubA.id, reader)).status, 404);
    assert.equal((await readRoomRequest(relay.baseUrl, pubB.id, reader)).status, 200);

    // Deleting account B removes only B's rooms and invalidates its token.
    const del = await jsonRequest(relay.baseUrl, '/api/account/delete', { method: 'POST', token: tokenB });
    assert.equal(del.status, 200);
    assert.equal((await readRoomRequest(relay.baseUrl, pubB.id, reader)).status, 404);
    assert.equal((await readRoomRequest(relay.baseUrl, codeRoom.id, reader, 'secret-code-xyz')).status, 200, 'A/owner data untouched');
    const afterDelete = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: tokenB, body: { rooms: [] } });
    assert.equal(afterDelete.status, 401);

    // Owner can still sync after tenant activity.
    const ownerAgain = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: relay.ownerToken, body: { rooms: [room('ownerroom1'), room('ownerroom2')] } });
    assert.equal(ownerAgain.status, 200);
    assert.equal((await readRoomRequest(relay.baseUrl, codeRoom.id, reader, 'secret-code-xyz')).status, 200);
  } finally {
    await serviceA.close().catch(() => {});
    await serviceB.close().catch(() => {});
    await relay.close();
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.rm(dirB, { recursive: true, force: true });
  }
});

test('multi-tenant relay: registration disabled and invite-code gate', async (t) => {
  const closed = await startRelay({ allowRegistration: false });
  if (closed.skip) return t.skip('python not available');
  try {
    const health = await (await fetch(`${closed.baseUrl}/api/health`)).json();
    assert.equal(health.registrationOpen, false);
    assert.equal(health.pluginOnly, true);
    const noPlugin = await jsonRequest(closed.baseUrl, '/api/register', { method: 'POST', body: {} });
    assert.equal(noPlugin.status, 403);
    assert.equal((await noPlugin.json()).error, 'plugin_required');
    const res = await jsonRequest(closed.baseUrl, '/api/register', { method: 'POST', body: {}, plugin: true });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).error, 'registration_disabled');
    const readerRes = await jsonRequest(closed.baseUrl, '/api/reader/register', { method: 'POST', body: {}, plugin: true });
    assert.equal(readerRes.status, 403);
    assert.equal((await readerRes.json()).error, 'registration_disabled');
  } finally {
    await closed.close();
  }

  const gated = await startRelay({ allowRegistration: true, inviteCode: 'let-me-in' });
  try {
    const wrong = await jsonRequest(gated.baseUrl, '/api/register', { method: 'POST', body: { invite: 'nope' }, plugin: true });
    assert.equal(wrong.status, 403);
    assert.equal((await wrong.json()).error, 'invalid_invite');
    const right = await jsonRequest(gated.baseUrl, '/api/register', { method: 'POST', body: { invite: 'let-me-in', name: 'tester' }, plugin: true });
    assert.equal(right.status, 200);
    const payload = await right.json();
    assert.match(payload.token, /^rr_/);
    assert.match(payload.accountId, /^[0-9a-f]{8}$/);
    // Readers enroll with a plugin header only (no invite needed).
    const readerToken = await enrollReader(gated.baseUrl);
    assert.match(readerToken, /^rd_/);
    // Registration rate limit: 5 per hour per IP, so the 6th attempt is rejected.
    let lastStatus = 0;
    for (let i = 0; i < 4; i += 1) {
      const r = await jsonRequest(gated.baseUrl, '/api/register', { method: 'POST', body: { invite: 'let-me-in' }, plugin: true });
      lastStatus = r.status;
    }
    assert.equal(lastStatus, 429);
  } finally {
    await gated.close();
  }
});

test('service relay enrollment: rejects invalid base url and maps registration errors', async () => {
  const { ReadingService } = await loadLib('lib/service.js');
  const http = await import('node:http');
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', plugin: req.headers['x-reading-plugin'] || '' });
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'registration_disabled' }));
  });
  await listenSafe(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-mt-err-'));
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  try {
    await assert.rejects(() => service.registerShareRelay({ baseUrl: 'ftp://x' }), (e) => e.code === 'BAD_REQUEST');
    await assert.rejects(() => service.registerShareRelay({ baseUrl: 'http://u:p@x' }), (e) => e.code === 'BAD_REQUEST');
    await assert.rejects(
      () => service.registerShareRelay({ baseUrl }),
      (e) => e.code === 'NETWORK' && /未开放公共注册/.test(e.message),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/register');
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].plugin, '1');
    // Failed enrollment must not overwrite the existing relay settings.
    assert.equal(service.shareStatus().remote.configured, false);
    assert.equal(service.shareStatus().remote.enabled, false);
  } finally {
    await service.close();
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('share discover: lists public rooms and reads them in-plugin with code gate and sanitizing', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 5, maxRooms: 10 });
  if (relay.skip) return t.skip('python not available');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-discover-'));
  const dirReader = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-discover-reader-'));
  const { ReadingService } = await loadLib('lib/service.js');
  const service = new ReadingService({ dataDir: dir, desktopBridge: false });
  // A plain reader: no publishing account on the relay, only the plugin.
  const readerService = new ReadingService({ dataDir: dirReader, desktopBridge: false });
  try {
    // A malicious room synced directly by the owner: the relay sanitizes the
    // HTML before storing it, and the plugin sanitizes again before embedding.
    const xss = await jsonRequest(relay.baseUrl, '/api/rooms/sync', { method: 'POST', token: relay.ownerToken, body: { rooms: [
      room('discoverxss', { title: '恶意房间', publishedAt: '2026-01-01T00:00:00Z', html: '<p>safe-part</p><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">link</a>' }),
    ] } });
    assert.equal(xss.status, 200);
    // The relay itself sanitizes on write: dangerous markup never persists.
    const storedHtml = relayQuery(relay.dbFile, 'SELECT html FROM rooms WHERE id=?', ['discoverxss'])[0].html;
    assert.ok(storedHtml.includes('safe-part'));
    assert.ok(!/<script/i.test(storedHtml));
    assert.ok(!/onerror/i.test(storedHtml));
    assert.ok(!/javascript:/i.test(storedHtml));

    await service.registerShareRelay({ baseUrl: relay.baseUrl });
    const pub = await service.shareRoomCreate({ title: '公开文章', body: '<p>hello-public</p>', access: { mode: 'public' } });
    await service.shareRoomPublish(pub.id);
    const locked = await service.shareRoomCreate({ title: '口令文章', body: '<p>hello-secret</p>', access: { mode: 'public' } });
    await service.shareRoomPublish(locked.id, { access: { mode: 'code', code: 'open-sesame-42', hint: '芝麻' } });
    // A withdrawn room must not appear in discovery.
    const offline = await service.shareRoomCreate({ title: '已下线', body: '<p>gone</p>', access: { mode: 'public' } });
    await service.shareRoomPublish(offline.id);
    await service.shareRoomOffline(offline.id);

    await readerService.updateSettings({ share: { remote: { baseUrl: relay.baseUrl } } });
    assert.equal((await fetch(`${relay.baseUrl}/api/rooms`)).status, 403);
    // Service-level discovery auto-enrolls a read-only token.
    const listed = await readerService.discoverShareRooms();
    assert.equal(listed.baseUrl, relay.baseUrl);
    const readerToken = readerService.store.getSettings().share.remote.readerToken;
    assert.match(readerToken, /^rd_/);
    assert.equal(readerService.store.getSettings().share.remote.readerBaseUrl, relay.baseUrl);
    assert.equal(readerService.shareStatus().remote.readerConfigured, true);
    // Second call reuses the stored token instead of enrolling again.
    await readerService.discoverShareRooms();
    assert.equal(readerService.store.getSettings().share.remote.readerToken, readerToken);
    const readerRows = relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM readers');
    assert.equal(readerRows[0].n, 1);
    assert.ok(!(await readDbBytes(relay.dbFile)).includes(readerToken));

    // Raw relay list needs plugin header + token, and never leaks html or hashes.
    const rawList = await (await jsonRequest(relay.baseUrl, '/api/rooms', { token: readerToken, plugin: true })).json();
    const rawIds = rawList.rooms.map((r) => r.id);
    assert.ok(rawIds.includes(pub.id) && rawIds.includes(locked.id) && rawIds.includes('discoverxss'));
    assert.ok(!rawIds.includes(offline.id));
    for (const r of rawList.rooms) {
      assert.equal('html' in r, false);
      assert.equal('codeHash' in r, false);
      assert.equal('code' in r, false);
    }
    assert.equal(rawList.rooms.find((r) => r.id === locked.id).accessMode, 'code');
    assert.equal(rawList.rooms.find((r) => r.id === pub.id).accessMode, 'public');

    const ids = listed.rooms.map((r) => r.id);
    assert.ok(ids.includes(pub.id) && ids.includes(locked.id) && ids.includes('discoverxss'));
    assert.ok(!ids.includes(offline.id));
    for (const r of listed.rooms) assert.equal('html' in r, false);

    // Reading a public room inside the plugin.
    const readPub = await readerService.discoverShareRoom(pub.id);
    assert.equal(readPub.state, 'ok');
    assert.equal(readPub.room.title, '公开文章');
    assert.ok(readPub.room.html.includes('hello-public'));

    // XSS room is sanitized server-side by the plugin.
    const readXss = await readerService.discoverShareRoom('discoverxss');
    assert.equal(readXss.state, 'ok');
    assert.ok(readXss.room.html.includes('safe-part'));
    assert.ok(!/<script/i.test(readXss.room.html));
    assert.ok(!/onerror/i.test(readXss.room.html));
    assert.ok(!/javascript:/i.test(readXss.room.html));

    // Code-protected room flow.
    const needCode = await readerService.discoverShareRoom(locked.id);
    assert.equal(needCode.state, 'code_required');
    assert.equal(needCode.codeHint, '芝麻');
    assert.equal(needCode.title, '口令文章');
    assert.equal('html' in needCode, false);
    const wrongCode = await readerService.discoverShareRoom(locked.id, 'bad-code');
    assert.equal(wrongCode.state, 'code_incorrect');
    assert.equal(wrongCode.codeHint, '芝麻');
    const goodCode = await readerService.discoverShareRoom(locked.id, 'open-sesame-42');
    assert.equal(goodCode.state, 'ok');
    assert.ok(goodCode.room.html.includes('hello-secret'));

    // Missing / withdrawn room and bad ids.
    await assert.rejects(() => readerService.discoverShareRoom('no-such-room'), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(() => readerService.discoverShareRoom(offline.id), (e) => e.code === 'NOT_FOUND');
    await assert.rejects(() => readerService.discoverShareRoom('../etc'), (e) => e.code === 'BAD_REQUEST');
    // Browser pages stay closed even with a valid code.
    assert.equal((await fetch(`${relay.baseUrl}/room/${locked.id}?code=open-sesame-42`)).status, 403);
    assert.equal((await fetch(`${relay.baseUrl}/`)).status, 403);
    // The publisher's own account token also works for discovery/reading.
    const ownList = await service.discoverShareRooms();
    assert.ok(ownList.rooms.some((r) => r.id === pub.id));
  } finally {
    await service.close().catch(() => {});
    await readerService.close().catch(() => {});
    await relay.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dirReader, { recursive: true, force: true });
  }
});

test('share interactions: likes toggle per identity, comments, ownership, code rooms, persistence', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 4, maxRooms: 8 });
  if (relay.skip) return t.skip('python not available');
  const dirPub = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-interact-pub-'));
  const dirR1 = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-interact-r1-'));
  const dirR2 = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-interact-r2-'));
  const { ReadingService } = await loadLib('lib/service.js');
  const publisher = new ReadingService({ dataDir: dirPub, desktopBridge: false });
  const readerOne = new ReadingService({ dataDir: dirR1, desktopBridge: false });
  const readerTwo = new ReadingService({ dataDir: dirR2, desktopBridge: false });
  try {
    await publisher.registerShareRelay({ baseUrl: relay.baseUrl });
    const pub = await publisher.shareRoomCreate({ title: '互动文章', body: '<p>interact-body</p>', access: { mode: 'public' } });
    const pubRoom = await publisher.shareRoomPublish(pub.id);
    const locked = await publisher.shareRoomCreate({ title: '口令互动', body: '<p>secret-body</p>', access: { mode: 'public' } });
    const lockedRoom = await publisher.shareRoomPublish(locked.id, { access: { mode: 'code', code: 'sesame-77', hint: '种子' } });

    for (const s of [readerOne, readerTwo]) {
      await s.updateSettings({ share: { remote: { baseUrl: relay.baseUrl } } });
    }
    const listedBefore = await readerOne.discoverShareRooms();
    const itemBefore = listedBefore.rooms.find((r) => r.id === pubRoom.id);
    assert.equal(itemBefore.likeCount, 0);
    assert.equal(itemBefore.commentCount, 0);
    assert.equal(itemBefore.liked, false);

    // --- likes: like, repeat idempotent, second identity, unlike ---
    const like1 = await readerOne.setDiscoverShareLike(pubRoom.id, true);
    assert.deepEqual(like1, { liked: true, likeCount: 1 });
    const like1again = await readerOne.setDiscoverShareLike(pubRoom.id, true);
    assert.deepEqual(like1again, { liked: true, likeCount: 1 });
    const like2 = await readerTwo.setDiscoverShareLike(pubRoom.id, true);
    assert.deepEqual(like2, { liked: true, likeCount: 2 });
    // The publisher's account token is its own identity too.
    const likePub = await publisher.setDiscoverShareLike(pubRoom.id, true);
    assert.deepEqual(likePub, { liked: true, likeCount: 3 });
    const listedAfterLike = await readerOne.discoverShareRooms();
    const itemLiked = listedAfterLike.rooms.find((r) => r.id === pubRoom.id);
    assert.equal(itemLiked.likeCount, 3);
    assert.equal(itemLiked.liked, true);
    const readAsOne = await readerOne.discoverShareRoom(pubRoom.id);
    assert.equal(readAsOne.room.likeCount, 3);
    assert.equal(readAsOne.room.liked, true);
    const unliked = await readerOne.setDiscoverShareLike(pubRoom.id, false);
    assert.deepEqual(unliked, { liked: false, likeCount: 2 });
    const stateOne = await readerOne.discoverShareInteractions(pubRoom.id);
    assert.equal(stateOne.liked, false);
    assert.equal(stateOne.likeCount, 2);
    const stateTwo = await readerTwo.discoverShareInteractions(pubRoom.id);
    assert.equal(stateTwo.liked, true);
    const statePub = await publisher.discoverShareInteractions(pubRoom.id);
    assert.equal(statePub.liked, true);

    // --- comments: add, list, identity-aware flags ---
    const c1 = await readerOne.addDiscoverShareComment(pubRoom.id, '第一条评论\n第二行', '读者甲');
    assert.match(c1.comment.id, /^[0-9a-f]{12}$/);
    assert.equal(c1.comment.mine, true);
    assert.equal(c1.comment.canDelete, true);
    assert.equal(c1.comment.name, '读者甲');
    assert.equal(c1.comment.content, '第一条评论\n第二行');
    assert.equal(c1.commentCount, 1);
    const c2 = await publisher.addDiscoverShareComment(pubRoom.id, '作者回复', '');
    assert.equal(c2.comment.name, '匿名读者');
    assert.equal(c2.commentCount, 2);
    const stateOne2 = await readerOne.discoverShareInteractions(pubRoom.id);
    assert.equal(stateOne2.likeCount, 2);
    assert.equal(stateOne2.commentCount, 2);
    assert.equal(stateOne2.comments.length, 2);
    // newest last; reader sees own comment deletable and the publisher's comment not deletable by reader
    assert.equal(stateOne2.comments[0].id, c1.comment.id);
    assert.equal(stateOne2.comments[0].canDelete, true);
    assert.equal(stateOne2.comments[1].canDelete, false);
    assert.equal(stateOne2.comments[1].mine, false);
    // publisher owns the room: can delete both
    const statePub2 = await publisher.discoverShareInteractions(pubRoom.id);
    assert.equal(statePub2.comments[0].canDelete, true);
    assert.equal(statePub2.comments[1].canDelete, true);
    assert.equal(statePub2.comments[1].mine, true);
    // reader's discoverShareRoom also carries commentCount
    const readPub2 = await readerOne.discoverShareRoom(pubRoom.id);
    assert.equal(readPub2.room.commentCount, 2);

    // --- validation ---
    await assert.rejects(() => readerOne.addDiscoverShareComment(pubRoom.id, '   '), (e) => e.code === 'BAD_REQUEST');
    await assert.rejects(() => readerOne.addDiscoverShareComment(pubRoom.id, 'x'.repeat(1001)), (e) => e.code === 'BAD_REQUEST');
    const readerToken = readerOne.store.getSettings().share.remote.readerToken;
    const emptyRaw = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/comments`, { method: 'POST', token: readerToken, plugin: true, body: { content: '  ' } });
    assert.equal(emptyRaw.status, 400);
    assert.equal((await emptyRaw.json()).error, 'empty comment');
    const longRaw = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/comments`, { method: 'POST', token: readerToken, plugin: true, body: { content: 'x'.repeat(1001) } });
    assert.equal(longRaw.status, 400);
    assert.equal((await longRaw.json()).error, 'comment too long');
    // identical clientKey from the same author is deduplicated on retry and never exposed
    const dedupeBody = { content: '重试去重评论', name: '读者甲', clientKey: 'dedupe-test-0001' };
    const dedupe1 = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/comments`, { method: 'POST', token: readerToken, plugin: true, body: dedupeBody });
    assert.equal(dedupe1.status, 200);
    const d1 = await dedupe1.json();
    const dedupe2 = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/comments`, { method: 'POST', token: readerToken, plugin: true, body: dedupeBody });
    assert.equal(dedupe2.status, 200);
    const d2 = await dedupe2.json();
    assert.equal(d2.comment.id, d1.comment.id);
    assert.equal(d2.commentCount, d1.commentCount);
    const dedupeList = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/interactions`, { token: readerToken, plugin: true });
    assert.ok(!JSON.stringify(await dedupeList.json()).includes('dedupe-test-0001'));
    const dedupeCleanup = await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/comment/delete`, { method: 'POST', token: readerToken, plugin: true, body: { commentId: d1.comment.id } });
    assert.equal(dedupeCleanup.status, 200);
    // header/token gates
    assert.equal((await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/interactions`, { token: readerToken })).status, 403);
    assert.equal((await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/interactions`, { plugin: true })).status, 401);
    // comment endpoints are plugin-only: even a valid account token without header is rejected
    const pubToken = publisher.store.getSettings().share.remote.token;
    assert.equal((await jsonRequest(relay.baseUrl, `/api/room/${pubRoom.id}/like`, { method: 'POST', token: pubToken, body: { liked: true } })).status, 403);

    // --- delete permissions ---
    await assert.rejects(
      () => readerTwo.deleteDiscoverShareComment(pubRoom.id, c1.comment.id),
      (e) => /只能删除自己的评论/.test(String(e.message)),
    );
    // still there after forbidden attempt
    assert.equal((await readerOne.discoverShareInteractions(pubRoom.id)).commentCount, 2);
    const delOwn = await readerOne.deleteDiscoverShareComment(pubRoom.id, c1.comment.id);
    assert.equal(delOwn.commentCount, 1);
    // re-add then the room owner (publisher account) deletes the reader's comment
    const c3 = await readerTwo.addDiscoverShareComment(pubRoom.id, '待由主人删除', '读者乙');
    assert.equal(c3.comment.name, '读者乙');
    const delByOwner = await publisher.deleteDiscoverShareComment(pubRoom.id, c3.comment.id);
    assert.equal(delByOwner.commentCount, 1);
    // deleting again or an invalid id fails cleanly
    await assert.rejects(
      () => publisher.deleteDiscoverShareComment(pubRoom.id, c3.comment.id),
      (e) => /评论不存在或已被删除/.test(String(e.message)),
    );
    await assert.rejects(
      () => publisher.deleteDiscoverShareComment(pubRoom.id, 'not-hex'),
      (e) => e.code === 'BAD_REQUEST',
    );

    // --- code-protected rooms: interactions need the access code ---
    await assert.rejects(
      () => readerOne.discoverShareInteractions(lockedRoom.id),
      (e) => /访问口令/.test(String(e.message)),
    );
    await assert.rejects(
      () => readerOne.setDiscoverShareLike(lockedRoom.id, true),
      (e) => /访问口令/.test(String(e.message)),
    );
    await assert.rejects(
      () => readerOne.addDiscoverShareComment(lockedRoom.id, '无口令', '', 'wrong-code'),
      (e) => /访问口令/.test(String(e.message)),
    );
    const lockedLike = await readerOne.setDiscoverShareLike(lockedRoom.id, true, 'sesame-77');
    assert.deepEqual(lockedLike, { liked: true, likeCount: 1 });
    const lockedComment = await readerOne.addDiscoverShareComment(lockedRoom.id, '口令房间评论', '读者甲', 'sesame-77');
    assert.equal(lockedComment.commentCount, 1);
    const lockedState = await readerOne.discoverShareInteractions(lockedRoom.id, 'sesame-77');
    assert.equal(lockedState.liked, true);
    assert.equal(lockedState.likeCount, 1);
    assert.equal(lockedState.commentCount, 1);
    assert.equal(lockedState.comments[0].content, '口令房间评论');
    const lockedRoomRead = await readerOne.discoverShareRoom(lockedRoom.id, 'sesame-77');
    assert.equal(lockedRoomRead.room.likeCount, 1);
    assert.equal(lockedRoomRead.room.commentCount, 1);
    assert.equal(lockedRoomRead.room.liked, true);

    // --- persistence: SQLite stores interactions, no raw tokens ---
    const likeRows = relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM likes');
    assert.ok(likeRows[0].n > 0, 'likes must be persisted');
    const commentRows = relayQuery(relay.dbFile, 'SELECT content FROM comments');
    assert.ok(commentRows.length > 0, 'comments must be persisted');
    assert.ok(!commentRows.some((row) => row.content === '待由主人删除'), 'deleted comments must be gone');
    const storedText = await readDbBytes(relay.dbFile);
    assert.ok(!storedText.includes(readerToken));
    assert.ok(!storedText.includes(pubToken));
    // offline room: interactions are refused
    await publisher.shareRoomOffline(pubRoom.id);
    await assert.rejects(
      () => readerOne.setDiscoverShareLike(pubRoom.id, true),
      (e) => /房间不存在或已下线/.test(String(e.message)),
    );
  } finally {
    await publisher.close().catch(() => {});
    await readerOne.close().catch(() => {});
    await readerTwo.close().catch(() => {});
    await relay.close();
    await fs.rm(dirPub, { recursive: true, force: true });
    await fs.rm(dirR1, { recursive: true, force: true });
    await fs.rm(dirR2, { recursive: true, force: true });
  }
});

test('relay sanitizes stored HTML server-side and enforces a total storage quota', async (t) => {
  const relay = await startRelay({ maxTotalBytes: 1024 * 1024 });
  if (relay.skip) return t.skip('python not available');
  try {
    const regA = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: {} });
    assert.equal(regA.status, 200);
    const tokenA = (await regA.json()).token;
    const regB = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: {} });
    assert.equal(regB.status, 200);
    const tokenB = (await regB.json()).token;

    const dirty = '<p onclick="steal()">ok-text</p><script>alert(1)</script><iframe src="https://evil.example"></iframe>'
      + '<a href="javascript:alert(2)">bad-link</a><img src="https://example.com/a.png" onerror="alert(3)">'
      + '<div style="color:red;position:fixed;background-image:url(javascript:alert(4))">styled</div>';
    const synced = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: tokenA, body: { rooms: [room('sanitizeme', { html: dirty })] },
    });
    assert.equal(synced.status, 200);
    const storedHtml = relayQuery(relay.dbFile, 'SELECT html FROM rooms WHERE id=?', ['sanitizeme'])[0].html;
    assert.ok(storedHtml.includes('ok-text'));
    assert.ok(!/onclick/i.test(storedHtml));
    assert.ok(!/<script/i.test(storedHtml));
    assert.ok(!/<iframe/i.test(storedHtml));
    assert.ok(!/javascript:/i.test(storedHtml));
    assert.ok(!/onerror/i.test(storedHtml));
    assert.ok(!/position\s*:/i.test(storedHtml));
    assert.ok(/color\s*:\s*red/i.test(storedHtml));
    assert.ok(storedHtml.includes('src="https://example.com/a.png"'));

    // Exceeding the relay-wide byte quota is refused before committing the room.
    const huge = room('huge-room', { html: `<p>${'x'.repeat(1100000)}</p>` });
    const over = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: tokenA, body: { rooms: [room('sanitizeme'), huge] },
    });
    assert.equal(over.status, 403);
    assert.equal((await over.json()).error, 'storage_capacity_reached');
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM rooms WHERE id=?', ['huge-room'])[0].n, 0);
    // Existing room was not changed by the refused transaction either.
    assert.equal(relayQuery(relay.dbFile, 'SELECT html FROM rooms WHERE id=?', ['sanitizeme'])[0].html, storedHtml);

    // Another tenant's large room is refused as well (quota is relay-wide).
    const hugeB = room('huge-room-b', { html: `<p>${'y'.repeat(1050000)}</p>` });
    const bigB = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: tokenB, body: { rooms: [hugeB] },
    });
    assert.equal(bigB.status, 403);
    assert.equal((await bigB.json()).error, 'storage_capacity_reached');
    // A small room from another tenant still fits.
    const smallB = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: tokenB, body: { rooms: [room('small-b')] },
    });
    assert.equal(smallB.status, 200);
  } finally {
    await relay.close();
  }
});

test('relay migrates legacy version-3 JSON into SQLite and sanitizes legacy rooms', async (t) => {
  const python = findPython();
  if (!python) return t.skip('python not available');
  const { createHash } = await import('node:crypto');
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const legacyOwnerToken = 'owner-token-0123456789abcdef';
  const legacyReaderToken = 'legacy-reader-token-abcdef';
  const legacyAccountToken = 'legacy-account-token-123456';
  const legacyAccountId = 'acct0001';
  const seedLegacy = {
    version: 3,
    updatedAt: '2026-11-01T00:00:00Z',
    accounts: [{ id: legacyAccountId, name: 'Legacy', tokenHash: hash(legacyAccountToken), createdAt: '2026-01-01T00:00:00Z' }],
    readers: [{ tokenHash: hash(legacyReaderToken), createdAt: '2026-01-02T00:00:00Z' }],
    rooms: [
      room('legacy-public', {
        owner: legacyAccountId, title: '迁移文章', publishedAt: '2026-10-01T00:00:00Z',
        html: '<p>legacy-public-body</p><script>alert(1)</script><img src="https://example.com/l.png" onerror="alert(2)">',
      }),
      room('legacy-code', {
        owner: legacyAccountId, title: '旧口令文章', accessMode: 'code', codeHash: hash('legacy-code-77'), status: 'published',
        html: '<p>legacy-secret-body</p>',
      }),
    ],
    interactions: {
      'legacy-public': {
        likes: [`a:${legacyAccountId}`],
        comments: [{ id: 'abcdef123456', author: '老读者', content: '旧评论内容', createdAt: '2026-10-02T00:00:00Z', authorKey: `a:${legacyAccountId}`, clientKey: 'legacy-key' }],
      },
    },
  };
  const relay = await startRelay({ seedLegacy });
  try {
    assert.equal(relay.health.version, 5);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM rooms')[0].n, 2);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 1);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM readers')[0].n, 1);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM likes')[0].n, 1);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM comments')[0].n, 1);
    const migratedHtml = relayQuery(relay.dbFile, 'SELECT html FROM rooms WHERE id=?', ['legacy-public'])[0].html;
    assert.ok(migratedHtml.includes('legacy-public-body'));
    assert.ok(!/<script/i.test(migratedHtml));
    assert.ok(!/onerror/i.test(migratedHtml));
    // The original JSON stays on disk as a backup and still holds its data.
    const backup = JSON.parse(await fs.readFile(relay.dataFile, 'utf8'));
    assert.equal(backup.version, 3);
    assert.equal(backup.rooms.length, 2);
    // Legacy tokens (hashed as before) still authenticate after migration.
    const list = await jsonRequest(relay.baseUrl, '/api/rooms', { token: legacyReaderToken, plugin: true });
    assert.equal(list.status, 200);
    const listJson = await list.json();
    const legacy = listJson.rooms.find((r) => r.id === 'legacy-public');
    assert.equal(legacy.likeCount, 1);
    assert.equal(legacy.commentCount, 1);
    const read = await readRoomRequest(relay.baseUrl, 'legacy-public', legacyReaderToken);
    assert.equal(read.status, 200);
    assert.ok((await read.json()).room.html.includes('legacy-public-body'));
    const locked = await readRoomRequest(relay.baseUrl, 'legacy-code', legacyReaderToken);
    assert.equal(locked.status, 401);
    assert.equal((await locked.json()).error, 'code_required');
    const acct = await jsonRequest(relay.baseUrl, '/api/account', { token: legacyAccountToken });
    assert.equal(acct.status, 200);
    assert.equal((await acct.json()).accountId, legacyAccountId);
    // Legacy account token remains valid for sync and writes SQLite (not JSON).
    const update = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: legacyAccountToken, body: { rooms: [room('legacy-new', { owner: legacyAccountId })] },
    });
    assert.equal(update.status, 200);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM rooms')[0].n, 1);
    assert.equal(JSON.parse(await fs.readFile(relay.dataFile, 'utf8')).rooms.length, 2, 'legacy backup is left untouched');
  } finally {
    await relay.close();
  }
});

test('relay comment rate limit ignores spoofed CF-Connecting-IP from direct clients', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 5 });
  if (relay.skip) return t.skip('python not available');
  try {
    const reader = await enrollReader(relay.baseUrl);
    const reg = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: {} });
    const publisherToken = (await reg.json()).token;
    const sync = await jsonRequest(relay.baseUrl, '/api/rooms/sync', {
      method: 'POST', token: publisherToken, body: { rooms: [room('ratelimitroom')] },
    });
    assert.equal(sync.status, 200);
    let lastStatus = 0;
    for (let i = 0; i < 11; i += 1) {
      const res = await fetch(`${relay.baseUrl}/api/room/ratelimitroom/comments`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${reader}`,
          'X-Reading-Plugin': '1',
          'CF-Connecting-IP': `203.0.113.${i + 1}`,
          'X-Forwarded-For': `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({ content: `comment-${i}`, name: '读者', clientKey: `rate-key-${i}` }),
      });
      lastStatus = res.status;
      if (i < 10) assert.equal(res.status, 200, `comment ${i} should be accepted`);
      else {
        assert.equal(res.status, 429);
        assert.equal((await res.json()).error, 'rate_limited');
      }
    }
    assert.equal(lastStatus, 429);
  } finally {
    await relay.close();
  }
});

test('relay binds one publishing account per plugin install id', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 5 });
  if (relay.skip) return t.skip('python not available');
  try {
    const installId = 'install-id-0123456789abcdef';
    const first = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: { installId } });
    assert.equal(first.status, 200);
    const firstBody = await first.json();
    assert.match(firstBody.accountId, /^[0-9a-f]{8}$/);
    assert.match(firstBody.token, /^rr_/);
    const duplicate = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: { installId } });
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, 'already_registered');
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 1);
    const stored = relayQuery(relay.dbFile, 'SELECT installHash FROM accounts')[0].installHash;
    assert.match(stored, /^[0-9a-f]{64}$/);
    assert.notEqual(stored, installId);
    // A different plugin installation still gets its own isolated account.
    const second = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: { installId: 'install-id-other' } });
    assert.equal(second.status, 200);
    assert.notEqual((await second.json()).accountId, firstBody.accountId);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 2);
    const tooLong = await jsonRequest(relay.baseUrl, '/api/register', { method: 'POST', plugin: true, body: { installId: 'x'.repeat(129) } });
    assert.equal(tooLong.status, 400);
    assert.equal((await tooLong.json()).error, 'invalid_install_id');
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 2);
  } finally {
    await relay.close();
  }
});

test('service binds one relay account per plugin and rejects duplicate registration', async (t) => {
  const relay = await startRelay({ maxRoomsPerAccount: 5 });
  if (relay.skip) return t.skip('python not available');
  const { ReadingService } = await loadLib('lib/service.js');
  const dirA = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-bind-a-'));
  const dirLegacy = await fs.mkdtemp(path.join(os.tmpdir(), 'rlg-bind-legacy-'));
  const serviceA = new ReadingService({ dataDir: dirA, desktopBridge: false });
  const serviceLegacy = new ReadingService({ dataDir: dirLegacy, desktopBridge: false });
  let restarted = null;
  try {
    // Two rapid clicks: only the first registration runs; the second is rejected.
    const outcomes = await Promise.allSettled([
      serviceA.registerShareRelay({ baseUrl: relay.baseUrl }),
      serviceA.registerShareRelay({ baseUrl: relay.baseUrl }),
    ]);
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    const rejected = outcomes.find((o) => o.status === 'rejected');
    assert.equal(rejected.reason.code, 'CONFLICT');
    assert.match(rejected.reason.message, /正在注册中/);
    const settings = serviceA.store.getSettings();
    const bound = settings.share.remote;
    assert.match(bound.accountId, /^[0-9a-f]{8}$/);
    assert.ok(bound.accountBoundAt);
    assert.match(bound.token, /^rr_/);
    assert.equal(serviceA.shareStatus().remote.accountId, bound.accountId);
    assert.equal(serviceA.shareStatus().remote.bound, true);
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 1);
    // A later click after registration finished is rejected without network.
    await assert.rejects(
      () => serviceA.registerShareRelay({ baseUrl: relay.baseUrl }),
      (e) => e.code === 'CONFLICT' && /不能重复注册/.test(e.message),
    );
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 1);
    assert.equal(serviceA.store.getSettings().share.remote.token, bound.token);
    // Disabling relay and clearing the token must not clear the binding.
    await serviceA.updateSettings({ share: { remote: { enabled: false, token: '' } } });
    assert.equal(serviceA.store.getSettings().share.remote.token, '');
    assert.equal(serviceA.store.getSettings().share.remote.accountId, bound.accountId);
    await assert.rejects(
      () => serviceA.registerShareRelay({ baseUrl: relay.baseUrl }),
      (e) => e.code === 'CONFLICT' && e.message.includes(bound.accountId),
    );
    // Binding survives a plugin service restart.
    restarted = new ReadingService({ dataDir: dirA, desktopBridge: false });
    await restarted.init();
    assert.equal(restarted.shareStatus().remote.accountId, bound.accountId);
    assert.equal(restarted.shareStatus().remote.bound, true);
    await assert.rejects(() => restarted.registerShareRelay({ baseUrl: relay.baseUrl }), (e) => e.code === 'CONFLICT');
    // An existing install with a token but no binding metadata is also locked.
    await serviceLegacy.updateSettings({ share: { remote: { baseUrl: relay.baseUrl, token: 'rr_existing_legacy' } } });
    assert.equal(serviceLegacy.shareStatus().remote.bound, true);
    await assert.rejects(() => serviceLegacy.registerShareRelay({ baseUrl: relay.baseUrl }), (e) => e.code === 'CONFLICT');
    await serviceLegacy.updateSettings({ share: { remote: { token: '' } } });
    assert.ok(serviceLegacy.store.getSettings().share.remote.accountBoundAt);
    await assert.rejects(() => serviceLegacy.registerShareRelay({ baseUrl: relay.baseUrl }), (e) => e.code === 'CONFLICT');
    assert.equal(relayQuery(relay.dbFile, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 1);
  } finally {
    if (restarted) await restarted.close();
    await serviceA.close();
    await serviceLegacy.close();
    await relay.close();
    await fs.rm(dirA, { recursive: true, force: true });
    await fs.rm(dirLegacy, { recursive: true, force: true });
  }
});
